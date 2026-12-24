import * as fs from 'fs';
import { MemoryMetrics, ResourceScope } from '../core/types';

// Container / slice awareness.
//
// Inside a container /proc/meminfo and /proc/stat still describe the *host*
// unless lxcfs is in play, so a devcontainer pinned to 4 CPUs and 8 GB would
// happily report 94 cores and 15.4 GB. This module reads the cgroup our own
// process belongs to and derives the budget the kernel will actually enforce,
// plus the cgroup's own cumulative counters, which are the only honest way to
// measure usage inside a limit.
//
// Both layouts are handled: cgroup v2 (unified, files directly in the cgroup
// dir) and cgroup v1 (one mount per controller). A plain host session resolves
// to `confined: false`, so its numbers stay host-wide.

const CG_ROOT = '/sys/fs/cgroup';
const SELF_CGROUP = '/proc/self/cgroup';

/**
 * Values above this mean "no limit": cgroup v1 writes 2^63 - 4096.
 * Must stay a plain number — `1 << 63` wraps to 1 in JS bitwise math.
 */
const UNLIMITED = 2 ** 60;

export interface CGroupInfo {
  /** 2, 1, or 0 when nothing readable was found. */
  version: 1 | 2 | 0;
  /** Our cgroup path relative to the mount, e.g. "/" or "/kubepods/….scope". */
  path: string;
  memLimit: number | null;
  memCurrent: number | null;
  /** Page cache charged to this cgroup (v2 memory.stat "file"). */
  memFile: number | null;
  /** Anonymous memory (v2 memory.stat "anon"). */
  memAnon: number | null;
  swapLimit: number | null;
  swapCurrent: number | null;
  /** CPU quota expressed in cores, from cpu.max / cfs_quota. */
  cpuQuota: number | null;
  /** Explicit core ids from cpuset, when one is imposed. */
  cpuSet: number[] | null;
  /** Cumulative CPU time of the whole cgroup in microseconds. */
  cpuUsageUsec: number | null;
  /** Cumulative time the cgroup was throttled, microseconds. */
  cpuThrottledUsec: number | null;
  /** Pids belonging to this cgroup, null when unreadable. */
  procs: number[] | null;
  /** Cumulative bytes read/written by this cgroup, null when io is unaccounted. */
  ioRead: number | null;
  ioWritten: number | null;
}

export function emptyCGroup(): CGroupInfo {
  return {
    version: 0,
    path: '',
    memLimit: null,
    memCurrent: null,
    memFile: null,
    memAnon: null,
    swapLimit: null,
    swapCurrent: null,
    cpuQuota: null,
    cpuSet: null,
    cpuUsageUsec: null,
    cpuThrottledUsec: null,
    procs: null,
    ioRead: null,
    ioWritten: null,
  };
}

function readFirst(paths: string[]): string | null {
  for (const p of paths) {
    try {
      const s = fs.readFileSync(p, 'utf8');
      if (s.trim().length) {
        return s.trim();
      }
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Parse /proc/self/cgroup. Pure so the layout differences can be tested
 * without fabricating a container.
 *   v2 line: "0::/user.slice/….scope"      v1 line: "4:memory:/x"
 */
export function parseSelfCgroup(text: string): { v2: string; v1: Record<string, string> } {
  const out: { v2: string; v1: Record<string, string> } = { v2: '', v1: {} };
  for (const line of text.split('\n')) {
    const parts = line.split(':');
    if (parts.length !== 3) {
      continue;
    }
    const id = parts[0];
    const ctrl = parts[1];
    const path = parts[2].trim() || '/';
    if (id === '0' && ctrl === '') {
      out.v2 = path;
    } else if (ctrl) {
      // Keep both spellings: "cpu,cpuacct" as written and each controller on its
      // own, so callers can look the mount up either way.
      if (!(ctrl in out.v1)) {
        out.v1[ctrl] = path;
      }
      for (const c of ctrl.split(',')) {
        if (!(c in out.v1)) {
          out.v1[c] = path;
        }
      }
    }
  }
  return out;
}

function selfPaths(): { v2: string; v1: Record<string, string> } {
  try {
    return parseSelfCgroup(fs.readFileSync(SELF_CGROUP, 'utf8'));
  } catch {
    return { v2: '', v1: {} };
  }
}

/**
 * Candidate files for one cgroup attribute, in lookup order.
 *
 * Two worlds have to be told apart, and getting it wrong silently reports the
 * whole machine as if it were ours:
 *  - On a host, /sys/fs/cgroup is the real root: our own slice lives at
 *    <root>/<path>/file, and the same file at <root>/ describes *everybody*.
 *    So the root is never a fallback here.
 *  - Inside a container the mount is namespaced: /proc/self/cgroup still shows
 *    the host-side path (e.g. "/docker/<id>"), which does not exist in the
 *    container's view, while <root>/file *is* our own cgroup.
 */
export function candidatePaths(rel: string, file: string, containerized: boolean, root = CG_ROOT): string[] {
  const clean = rel.replace(/^\/+/, '').replace(/\/+$/, '');
  const out: string[] = [];
  if (clean) {
    out.push(`${root}/${clean}/${file}`);
  }
  // The mount root only stands in for us when we really are in a namespace.
  if (containerized || !clean) {
    out.push(`${root}/${file}`);
  }
  return out;
}

function parseBytes(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  if (raw === 'max' || raw === '-1') {
    return null;
  }
  const n = Number(raw.split(/\s+/)[0]);
  if (!Number.isFinite(n) || n < 0 || n >= UNLIMITED) {
    return null;
  }
  return n;
}

/** "0-3,8,10-11" -> [0,1,2,3,8,10,11]; "all" or a full range -> null-ish input handling */
export function parseCpuSet(raw: string | null): number[] | null {
  if (!raw || raw === 'all') {
    return null;
  }
  const ids = new Set<number>();
  for (const part of raw.split(',')) {
    const p = part.trim();
    if (!p) {
      continue;
    }
    const dash = p.split('-');
    const a = Number(dash[0]);
    const b = dash.length > 1 ? Number(dash[1]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) {
      return null;
    }
    for (let i = a; i <= b; i++) {
      ids.add(i);
    }
  }
  return ids.size ? Array.from(ids).sort((x, y) => x - y) : null;
}

/** "400000 100000" -> 4 cores; "max 100000" -> null. */
export function parseCpuMax(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const [quota, period] = raw.split(/\s+/);
  if (quota === 'max' || quota === '-1') {
    return null;
  }
  const q = Number(quota);
  const p = Number(period);
  if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0) {
    return null;
  }
  return q / p;
}

/**
 * cgroup v2 io.stat: "8:16 rbytes=4096 wbytes=12288 rios=1 wios=2".
 * Summed across devices, because the panel reports one aggregate rate.
 */
export function parseIoStat(text: string | null): { read: number; written: number } | null {
  if (!text) {
    return null;
  }
  let read = 0;
  let written = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const r = /(?:^|\s)rbytes=(\d+)/.exec(line);
    const w = /(?:^|\s)wbytes=(\d+)/.exec(line);
    if (r || w) {
      seen = true;
      read += r ? Number(r[1]) : 0;
      written += w ? Number(w[1]) : 0;
    }
  }
  return seen ? { read, written } : null;
}

function statValue(text: string | null, key: string): number | null {
  if (!text) {
    return null;
  }
  const hit = new RegExp(`^${key}\\s+(\\d+)$`, 'm').exec(text);
  return hit ? Number(hit![1]) : null;
}

function parseProcs(raw: string | null): number[] | null {
  if (!raw) {
    return null;
  }
  const ids = raw
    .split(/\s+/)
    .map((x) => Number(x))
    .filter((x) => Number.isInteger(x) && x > 0);
  return ids.length ? ids : null;
}

export function readCGroup(): CGroupInfo {
  const sp = selfPaths();
  const v2 = sp.v2 || '/';
  const namespaced = inContainer();
  const info = emptyCGroup();
  info.path = sp.v2 || Object.values(sp.v1)[0] || '';

  // ---- cgroup v2 (unified hierarchy) ------------------------------------
  if (readFirst([`${CG_ROOT}/cgroup.controllers`]) !== null) {
    const pick = (file: string) => readFirst(candidatePaths(v2, file, namespaced));
    const stat = pick('memory.stat');
    const cpuStat = pick('cpu.stat');
    info.version = 2;
    info.memLimit = parseBytes(pick('memory.max'));
    info.memCurrent = parseBytes(pick('memory.current'));
    info.memAnon = statValue(stat, 'anon');
    info.memFile = statValue(stat, 'file');
    info.swapLimit = parseBytes(pick('memory.swap.max'));
    info.swapCurrent = parseBytes(pick('memory.swap.current'));
    info.cpuQuota = parseCpuMax(pick('cpu.max'));
    info.cpuSet = parseCpuSet(pick('cpuset.cpus.effective'));
    info.cpuUsageUsec = statValue(cpuStat, 'usage_usec');
    info.cpuThrottledUsec = statValue(cpuStat, 'throttled_usec');
    info.procs = parseProcs(pick('cgroup.procs'));
    const io = parseIoStat(pick('io.stat'));
    if (io) {
      info.ioRead = io.read;
      info.ioWritten = io.written;
    }
    return info;
  }

  // ---- cgroup v1 (separate controller mounts) ---------------------------
  // A controller we have no line for cannot be located, and guessing the mount
  // root would report the whole machine, so only a namespace justifies it.
  const v1Pick = (rel: string | undefined, mount: string, file: string): string | null =>
    rel === undefined && !namespaced
      ? null
      : readFirst(candidatePaths(rel ?? '', file, namespaced, `${CG_ROOT}/${mount}`));
  const memRel = sp.v1.memory;
  const cpuRel = sp.v1.cpu ?? sp.v1['cpu,cpuacct'];
  const acctRel = sp.v1.cpuacct ?? sp.v1['cpu,cpuacct'];
  const setRel = sp.v1.cpuset;
  const blkRel = sp.v1.blkio ?? acctRel;
  if (Object.keys(sp.v1).length === 0) {
    return info;
  }
  info.version = 1;
  const memPick = (file: string) => v1Pick(memRel, 'memory', file);
  info.memLimit = parseBytes(memPick('memory.limit_in_bytes'));
  info.memCurrent = parseBytes(memPick('memory.usage_in_bytes'));
  const memstat = memPick('memory.stat');
  info.memFile = statValue(memstat, 'total_cache');
  info.memAnon = statValue(memstat, 'total_rss');
  info.swapLimit = parseBytes(memPick('memory.memsw.limit_in_bytes'));
  // v1 reports memsw as a combined total, so swap usage is the difference.
  const memsw = parseBytes(memPick('memory.memsw.usage_in_bytes'));
  if (memsw !== null && info.memCurrent !== null) {
    info.swapCurrent = Math.max(0, memsw - info.memCurrent);
  }

  const quota = parseBytes(v1Pick(cpuRel, 'cpu', 'cpu.cfs_quota_us'));
  const period = parseBytes(v1Pick(cpuRel, 'cpu', 'cpu.cfs_period_us'));
  if (quota && period) {
    info.cpuQuota = quota / period;
  }
  info.cpuSet = parseCpuSet(v1Pick(setRel, 'cpuset', 'cpuset.cpus'));
  const usageNs = parseBytes(v1Pick(acctRel, 'cpuacct', 'cpuacct.usage'));
  info.cpuUsageUsec = usageNs !== null ? Math.floor(usageNs / 1000) : null;
  info.procs = parseProcs(memPick('cgroup.procs'));
  // v1 blkio reports "device Read|Write bytes" lines per controller file.
  const blk = v1Pick(blkRel, 'blkio', 'blkio.io_service_recursive');
  if (blk) {
    let read = 0;
    let written = 0;
    for (const line of blk.split('\n')) {
      const m = /\s(\d+)\s+(\d+)$/.exec(line.trim());
      if (!m) {
        continue;
      }
      if (m[1] === 'Read') {
        read += Number(m[2]);
      } else if (m[1] === 'Write') {
        written += Number(m[2]);
      }
    }
    if (read || written) {
      info.ioRead = read;
      info.ioWritten = written;
    }
  }
  return info;
}

/** Rough container signals that do not depend on a limit being present. */
export function detectContainer(): boolean {
  for (const marker of ['/.dockerenv', '/run/.containerenv', '/dev/.lxc-boot-id']) {
    try {
      fs.accessSync(marker);
      return true;
    } catch {
      /* marker absent */
    }
  }
  try {
    return /containerd|kubepods|docker|lxc|podman|libpod/.test(fs.readFileSync('/proc/1/cgroup', 'utf8'));
  } catch {
    return false;
  }
}

let containerCached: boolean | null = null;

/**
 * Cached {@link detectContainer}: the markers cannot change while we run, and
 * {@link readCGroup} needs the answer on every attribute lookup.
 */
export function inContainer(): boolean {
  if (containerCached === null) {
    containerCached = detectContainer();
  }
  return containerCached;
}

export interface ScopeInput {
  /** "host" never confines, "container" always uses cgroup accounting. */
  mode?: 'auto' | 'host' | 'container';
  /** True when something other than a cgroup limit says "this is a container". */
  containerHint?: boolean;
}

/**
 * Decide the reporting scope. A slice that inherits no limit (a plain host
 * session, a systemd scope with "max") must not masquerade as a container,
 * while an unlimited `docker run` still must not report the whole host: the
 * container signals confine it even when no budget was set.
 */
export function resolveScope(
  g: CGroupInfo,
  hostCores: number,
  hostMemTotal: number,
  input: ScopeInput = {},
): ResourceScope {
  const mode = input.mode ?? 'auto';
  const hostDetail = `whole host · ${hostCores} CPUs · ${(hostMemTotal / 1024 ** 3).toFixed(1)} GB`;
  if (mode === 'host' || g.version === 0) {
    return {
      confined: false,
      kind: 'host',
      cgroupVersion: g.version,
      path: g.path,
      cores: hostCores,
      hostCores,
      memLimit: null,
      hostMemTotal,
      cpuSet: null,
      cpuQuota: null,
      procs: null,
      ioScoped: false,
      detail: hostDetail,
    };
  }

  const cpuSet = g.cpuSet && g.cpuSet.length > 0 && g.cpuSet.length < hostCores ? g.cpuSet : null;
  const cpuQuota = g.cpuQuota !== null && g.cpuQuota < hostCores ? g.cpuQuota : null;
  const memLimit = g.memLimit !== null && hostMemTotal > 0 && g.memLimit < hostMemTotal ? g.memLimit : null;
  const limited = cpuSet !== null || cpuQuota !== null || memLimit !== null;
  // cgroup counters exist => usage can be attributed to this cgroup alone.
  const accounted = g.cpuUsageUsec !== null || g.memCurrent !== null;
  const confined = limited || Boolean(input.containerHint) || (mode === 'container' && accounted);
  const cores = cpuQuota ?? (cpuSet ? cpuSet.length : hostCores);

  const bits: string[] = [`cgroup v${g.version}`];
  if (cpuQuota !== null) {
    bits.push(`${trimNum(cpuQuota)} CPU quota`);
  }
  if (cpuSet) {
    bits.push(`cpuset ${cpuSet.length} cores`);
  }
  if (memLimit) {
    bits.push(`${(memLimit / 1024 ** 3).toFixed(2)} GB limit`);
  }
  if (!limited) {
    bits.push('unlimited, host totals apply');
  }

  return {
    confined,
    kind: confined ? 'container' : 'host',
    cgroupVersion: g.version,
    path: g.path,
    cores,
    hostCores,
    memLimit,
    hostMemTotal,
    cpuSet,
    cpuQuota,
    procs: g.procs ? g.procs.length : null,
    ioScoped: g.ioRead !== null || g.ioWritten !== null,
    detail: confined ? bits.join(' · ') : hostDetail,
  };
}

function trimNum(v: number): string {
  return Number(v.toFixed(v < 10 ? 2 : 1)).toString();
}

/**
 * Memory reshaped to the cgroup budget. Anonymous memory counts as used and
 * charged page cache is reported separately, which is what `docker stats` and
 * the kernel's own OOM accounting do.
 */
export function containerMemory(g: CGroupInfo, scope: ResourceScope): MemoryMetrics | null {
  if (!scope.confined || g.memCurrent === null) {
    return null;
  }
  // An unbounded cgroup (scope.mode = "container" on the host) still has no
  // budget of its own, so MemTotal remains the honest denominator.
  const total = scope.memLimit ?? scope.hostMemTotal;
  if (!(total > 0)) {
    return null;
  }
  const cache = g.memFile ?? 0;
  const used = Math.min(total, g.memAnon ?? Math.max(0, g.memCurrent - cache));
  // v2 memory.swap.max is the swap headroom alone; a host without swap or
  // without a limit reports 0, which is what the card should then show.
  const swapTotal = g.swapLimit ?? 0;
  return {
    total,
    used,
    free: Math.max(0, total - used),
    cache,
    buffers: 0,
    swapTotal,
    swapUsed: g.swapCurrent ?? 0,
  };
}

/**
 * Container CPU utilisation from the cgroup's own cumulative time:
 * 100% means the whole quota was burnt during the interval. Returns null when
 * there is no baseline yet, so the caller can fall back to /proc/stat.
 */
export function cgroupCpuPct(
  prevUsec: number | null,
  curUsec: number | null,
  dt: number,
  cores: number,
): number | null {
  if (prevUsec === null || curUsec === null || dt <= 0 || cores <= 0) {
    return null;
  }
  const d = curUsec - prevUsec;
  if (d < 0) {
    return null; // cgroup moved or counter reset
  }
  return Math.min(100, (d / 1e6 / (dt * cores)) * 100);
}

/**
 * Disk throughput charged to this cgroup, or null when nothing is attributable.
 * Confined does not imply accounted: many images and slices simply have no io
 * controller delegated, and the host's /proc/diskstats is not ours to show, so
 * the honest answer there is "unknown" rather than somebody else's traffic.
 */
export function cgroupIoRates(
  prev: Pick<CGroupInfo, 'ioRead' | 'ioWritten'> | null,
  cur: Pick<CGroupInfo, 'ioRead' | 'ioWritten'> | null,
  dt: number,
): { read: number; written: number } | null {
  if (!prev || !cur || dt <= 0) {
    return null;
  }
  const pr = prev.ioRead;
  const pw = prev.ioWritten;
  const cr = cur.ioRead;
  const cw = cur.ioWritten;
  if (pr === null || pw === null || cr === null || cw === null || cr < pr || cw < pw) {
    return null;
  }
  return { read: (cr - pr) / dt, written: (cw - pw) / dt };
}

/** Throttling share of the interval, 0..100 — the reason a container feels slow. */
export function cgroupThrottlePct(
  prevUsec: number | null,
  curUsec: number | null,
  dt: number,
): number | null {
  if (prevUsec === null || curUsec === null || dt <= 0) {
    return null;
  }
  const d = curUsec - prevUsec;
  if (d < 0) {
    return null;
  }
  return Math.min(100, (d / 1e6 / dt) * 100);
}
