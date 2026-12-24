import * as fs from 'fs';
import { ProcSample } from '../core/types';

// Per-process sampling straight from /proc, following the same rules as htop:
// CPU% is the delta of utime+stime over the interval (100% = one core busy),
// memory is the resident set size. Only the cheap cumulative counters are read
// for every process; the owner name is resolved afterwards for the few rows
// that actually survive the ranking.

/** Jiffies per second (USER_HZ). Fixed at 100 by the Linux ABI on every arch. */
export const CLOCK_TICKS = 100;
/** stat reports RSS in pages; Linux keeps the 4 KiB default almost everywhere. */
export const PAGE_BYTES = 4096;

const PASSWD = '/etc/passwd';

/**
 * Parse one /proc/<pid>/stat line. comm is quoted and may contain spaces and
 * parentheses, so everything is indexed relative to the *last* ')': the token
 * after it is field 3, hence field N lands at index N - 3.
 * rss (field 24) is in pages; there is no uid in this file.
 */
export function parseStat(pid: number, text: string): ProcSample | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < 0) {
    return null;
  }
  const fields = text.slice(close + 2).trim().split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const rssPages = Number(fields[21]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) {
    return null;
  }
  return {
    pid,
    name: text.slice(open + 1, close),
    cpuTicks: utime + stime,
    rss: Number.isFinite(rssPages) ? rssPages * PAGE_BYTES : 0,
  };
}

/** Owner uid from /proc/<pid>/status; -1 when it cannot be read. */
function readUid(pid: number): number {
  try {
    const m = /^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? Number(m[1]) : -1;
  } catch {
    return -1;
  }
}

/**
 * Every process this user may read. Unreadable pids (exited, other users) are
 * skipped. `only` restricts the walk to a known pid set, which is what a
 * confined container needs: it is both honest (other processes are not ours to
 * report) and much cheaper than scanning /proc.
 */
export function readProcRaw(only?: Set<number> | null): ProcSample[] {
  if (only && only.size) {
    const picked: ProcSample[] = [];
    for (const pid of only) {
      try {
        const s = parseStat(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
        if (s) {
          picked.push(s);
        }
      } catch {
        /* exited since the cgroup file was read */
      }
    }
    return picked;
  }
  if (only) {
    return []; // a confined cgroup with no processes must not report the host
  }
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  const out: ProcSample[] = [];
  for (const entry of pids) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const s = parseStat(Number(entry), fs.readFileSync(`/proc/${entry}/stat`, 'utf8'));
      if (s) {
        out.push(s);
      }
    } catch {
      // The process exited between readdir and read, or is not readable.
    }
  }
  return out;
}

/** uid -> login name, resolved once from /etc/passwd and cached. */
export class UserNames {
  private map: Map<number, string> | null = null;

  of(uid: number): string {
    if (uid < 0) {
      return '?';
    }
    if (!this.map) {
      this.map = loadPasswd();
    }
    return this.map.get(uid) ?? String(uid);
  }
}

function loadPasswd(): Map<number, string> {
  const m = new Map<number, string>();
  try {
    for (const line of fs.readFileSync(PASSWD, 'utf8').split('\n')) {
      const p = line.split(':');
      if (p.length >= 3) {
        const uid = Number(p[2]);
        if (Number.isFinite(uid) && !m.has(uid)) {
          m.set(uid, p[0]);
        }
      }
    }
  } catch {
    /* no passwd file: fall back to numeric uids */
  }
  return m;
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
 * Rank a fresh sample against the previous one. Returns the union of the top
 * `limit` by CPU and the top `limit` by memory, so a memory hog is not lost
 * merely because it idles. Empty on the first call, which only seeds counters.
 */
export function topProcesses(
  prev: Map<number, ProcSample>,
  cur: ProcSample[],
  opts: TopOptions,
  users: UserNames,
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
  // Only the survivors get the extra status-file read.
  for (const r of out) {
    r.user = users.of(readUid(r.pid));
    if (!r.name) {
      r.name = `[${r.pid}]`;
    }
  }
  return out;
}

export function indexProcesses(samples: ProcSample[]): Map<number, ProcSample> {
  const m = new Map<number, ProcSample>();
  for (const s of samples) {
    m.set(s.pid, s);
  }
  return m;
}
