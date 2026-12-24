import * as fsp from 'fs/promises';
import { ProcSample } from '../core/types';
import { readText, mapLimit } from './asyncfs';

// Per-process sampling straight from /proc, following the same rules as htop:
// CPU% is the delta of utime+stime over the interval (100% = one core busy),
// memory is the resident set size. Only the cheap cumulative counters are read
// for every process (in fact they all come from the ONE /proc/<pid>/stat line);
// anything that needs an extra per-pid file is read afterwards, only for the few
// rows that survive the ranking, and only when a visible column asks for it.

/** Jiffies per second (USER_HZ). Fixed at 100 by the Linux ABI on every arch. */
export const CLOCK_TICKS = 100;
/** stat reports RSS in pages; Linux keeps the 4 KiB default almost everywhere. */
export const PAGE_BYTES = 4096;
/** Cap on concurrent /proc reads in one walk, to spare fds and the thread pool. */
const READ_CONCURRENCY = 32;

const PASSWD = '/etc/passwd';

/**
 * Parse one /proc/<pid>/stat line. comm is quoted and may contain spaces and
 * parentheses, so everything is indexed relative to the *last* ')': the token
 * after it is field 3, hence field N lands at index N - 3.
 *
 * Everything returned here comes from this single read, so exposing more of it
 * as columns is free of extra I/O: rss (24) plus state (3), ppid (4), nice (19),
 * num_threads (20), starttime (22) and vsize (23).
 */
export function parseStat(pid: number, text: string): ProcSample | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < 0) {
    return null;
  }
  const f = text.slice(close + 2).trim().split(/\s+/);
  const at = (field: number): string | undefined => f[field - 3];
  const num = (field: number): number | undefined => {
    const n = Number(at(field));
    return Number.isFinite(n) ? n : undefined;
  };
  const utime = num(14);
  const stime = num(15);
  if (utime === undefined || stime === undefined) {
    return null;
  }
  const rssPages = num(24);
  const vsizeBytes = num(23);
  const sample: ProcSample = {
    pid,
    name: text.slice(open + 1, close),
    cpuTicks: utime + stime,
    rss: rssPages !== undefined ? rssPages * PAGE_BYTES : 0,
    state: at(3),
    ppid: num(4),
    nice: num(19),
    threads: num(20),
    startTime: num(22),
    vsize: vsizeBytes,
  };
  return sample;
}

/**
 * Every process this user may read. Unreadable pids (exited, other users) are
 * skipped. `only` restricts the walk to a known pid set, which is what a
 * confined container needs: it is both honest (other processes are not ours to
 * report) and much cheaper than scanning /proc.
 *
 * Reads are async (fs.promises) so a host with hundreds of pids never blocks the
 * extension host's main thread, and they are paced via mapLimit.
 */
export async function readProcRaw(only?: Set<number> | null): Promise<ProcSample[]> {
  if (only) {
    if (!only.size) {
      return []; // a confined cgroup with no processes must not report the host
    }
    return mapLimit(Array.from(only), READ_CONCURRENCY, async (pid) => {
      const text = await readText(`/proc/${pid}/stat`);
      return text === null ? null : parseStat(pid, text);
    });
  }
  let entries: string[];
  try {
    entries = await fsp.readdir('/proc');
  } catch {
    return [];
  }
  const pids = entries.filter((e) => /^\d+$/.test(e)).map(Number);
  return mapLimit(pids, READ_CONCURRENCY, async (pid) => {
    const text = await readText(`/proc/${pid}/stat`);
    return text === null ? null : parseStat(pid, text);
  });
}

/** uid -> login name, loaded once from /etc/passwd (async) and cached. */
export class UserNames {
  private map: Map<number, string> | null = null;

  /** Populate the cache; safe to await on every tick, cheap after the first. */
  async load(): Promise<void> {
    if (this.map) {
      return;
    }
    const text = await readText(PASSWD);
    const m = new Map<number, string>();
    if (text !== null) {
      for (const line of text.split('\n')) {
        const p = line.split(':');
        if (p.length >= 3) {
          const uid = Number(p[2]);
          if (Number.isFinite(uid) && !m.has(uid)) {
            m.set(uid, p[0]);
          }
        }
      }
    }
    this.map = m;
  }

  of(uid: number): string {
    if (uid < 0) {
      return '?';
    }
    return this.map?.get(uid) ?? String(uid);
  }
}

export interface TopOptions {
  /** Rows kept per ranking. */
  limit: number;
  /** MemTotal in bytes, used for the MEM% column. */
  memTotal: number;
  /** Seconds elapsed since the previous sample. */
  dt: number;
}

/**
 * Rank a fresh sample against the previous one (pure, no I/O): returns the union
 * of the top `limit` by CPU and the top `limit` by memory, so a memory hog is not
 * lost merely because it idles. Empty on the first call, which only seeds
 * counters. Owner names and other extra-file fields are filled in afterwards by
 * {@link enrichProcesses}, so ranking stays synchronously unit-testable.
 */
export function topProcesses(
  prev: Map<number, ProcSample>,
  cur: ProcSample[],
  opts: TopOptions,
): ProcSample[] {
  const cap = Math.max(0, opts.limit);
  if (opts.dt <= 0 || cap === 0 || prev.size === 0) {
    return [];
  }
  const rows: ProcSample[] = [];
  for (const s of cur) {
    const p = prev.get(s.pid);
    if (!p) {
      continue; // new process: no baseline yet
    }
    const dTicks = s.cpuTicks - p.cpuTicks;
    if (dTicks < 0) {
      continue; // pid recycled, counters restarted
    }
    s.cpuPct = (dTicks / CLOCK_TICKS / opts.dt) * 100;
    s.memPct = opts.memTotal > 0 ? (s.rss / opts.memTotal) * 100 : 0;
    rows.push(s);
  }

  const byCpu = rows.slice().sort((a, b) => b.cpuPct! - a.cpuPct! || b.rss - a.rss).slice(0, cap);
  const byMem = rows.slice().sort((a, b) => b.rss - a.rss || b.cpuPct! - a.cpuPct!).slice(0, cap);
  const merged = new Map<number, ProcSample>();
  for (const r of byCpu) {
    merged.set(r.pid, r);
  }
  for (const r of byMem) {
    merged.set(r.pid, r);
  }

  const out = Array.from(merged.values()).sort((a, b) => b.cpuPct! - a.cpuPct! || b.rss - a.rss);
  for (const r of out) {
    if (!r.name) {
      r.name = `[${r.pid}]`;
    }
  }
  return out;
}

/** Which per-pid files an enabled column set needs, plus the boot time for AGE. */
export interface EnrichOptions {
  /** Extra sources to read for survivors; empty means enrich nothing but age. */
  sources: Set<'status' | 'cmdline' | 'io'>;
  /** Seconds since boot (/proc/uptime first field), for the AGE column. */
  uptimeSec: number | null;
  /** Whether the AGE column is visible; skips the startTime arithmetic otherwise. */
  needAge: boolean;
  users: UserNames;
}

/**
 * Fill the columns that cost an extra file, for the ranked survivors only, read
 * concurrently. A status read serves both `user` and `swap`; io serves the two
 * disk counters; cmdline the full argv. Missing files (exited, other users, a
 * hidden /proc) simply leave the field undefined → the cell renders "—".
 */
export async function enrichProcesses(rows: ProcSample[], opts: EnrichOptions): Promise<void> {
  const { sources, uptimeSec, needAge, users } = opts;
  await mapLimit(rows, READ_CONCURRENCY, async (r) => {
    if (needAge && uptimeSec !== null && r.startTime !== undefined) {
      // starttime is boot-relative jiffies; age is the remaining uptime seconds.
      r.ageSec = Math.max(0, uptimeSec - r.startTime / CLOCK_TICKS);
    }
    const jobs: Array<Promise<unknown>> = [];
    if (sources.has('status')) {
      jobs.push(
        readText(`/proc/${r.pid}/status`).then((s) => {
          if (s === null) {
            return;
          }
          const uid = /^Uid:\s+(\d+)/m.exec(s);
          r.user = users.of(uid ? Number(uid[1]) : -1);
          const swap = /^Swap:\s+(\d+)\s*kB/m.exec(s);
          if (swap) {
            r.swap = Number(swap[1]) * 1024;
          }
        }),
      );
    }
    if (sources.has('cmdline')) {
      jobs.push(
        readText(`/proc/${r.pid}/cmdline`).then((c) => {
          if (c !== null) {
            const argv = c.split('\0').filter(Boolean);
            r.cmdline = argv.length ? argv.join(' ') : `[${r.name}]`;
          }
        }),
      );
    }
    if (sources.has('io')) {
      jobs.push(
        readText(`/proc/${r.pid}/io`).then((io) => {
          if (io === null) {
            return;
          }
          const rr = /^rchar:\s+(\d+)/m.exec(io);
          const ww = /^wchar:\s+(\d+)/m.exec(io);
          if (rr) {
            r.ioRead = Number(rr[1]);
          }
          if (ww) {
            r.ioWrite = Number(ww[1]);
          }
        }),
      );
    }
    await Promise.all(jobs);
    return undefined;
  });
}

export function indexProcesses(samples: ProcSample[]): Map<number, ProcSample> {
  const m = new Map<number, ProcSample>();
  for (const s of samples) {
    m.set(s.pid, s);
  }
  return m;
}

/** Read /proc/uptime (seconds since boot) or null; used for the AGE column. */
export async function readUptimeSec(): Promise<number | null> {
  const text = await readText('/proc/uptime');
  if (text === null) {
    return null;
  }
  const n = Number(text.trim().split(/\s+/)[0]);
  return Number.isFinite(n) ? n : null;
}
