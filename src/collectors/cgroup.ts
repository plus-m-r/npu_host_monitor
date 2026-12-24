import { readText, pathExists } from './asyncfs';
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

async function readFirst(paths: string[]): Promise<string | null> {
  // Candidates are tried in order and most exist on the first hit, so a serial
  // walk is cheaper than racing reads that mostly throw on absent paths.
  for (const p of paths) {
    const s = await readText(p);
    if (s && s.trim().length) {
      return s.trim();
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

async function selfPaths(): Promise<{ v2: string; v1: Record<string, string> }> {
  const text = await readText(SELF_CGROUP);
  return text === null ? { v2: '', v1: {} } : parseSelfCgroup(text);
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

/**
 * Cgroup directories from our leaf up to the mount root, nearest first.
 *
 * A limit is enforced at *every* ancestor, so the budget that actually binds
 * this process is the tightest one along the chain. Container runtimes and
 * systemd routinely set it on a parent slice (\u2026/pod….slice) rather than on the
 * cgroup our process sits in, so reading only the leaf sees "max" and wrongly
 * concludes the whole machine is ours.
 */
export function cgroupDirs(rel: string, root = CG_ROOT): string[] {
  const clean = rel.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = clean ? clean.split('/') : [];
  const out: string[] = [];
  for (let i = parts.length; i >= 0; i--) {
    const sub = parts.slice(0, i).join('/');
    out.push(sub ? `${root}/${sub}` : root);
  }
  return out;
}

/**
 * The chain we are allowed to consult for our own budget.
 *
 * Inside a private cgroup namespace every level above us is still us (the mount
 * only shows our subtree), so the whole chain is fair game. Outside one - a
 * plain host session - an ancestor slice also holds everybody else's
 * processes, and the mount root is the entire machine, so only our own leaf may
 * speak for us. An unknown path locates nothing unless the namespace already
 * tells us the mount is ours.
 */
export function levelDirs(rel: string | undefined, namespaced: boolean, root = CG_ROOT): string[] {
  if (rel === undefined) {
    return namespaced ? [root] : [];
  }
  const chain = cgroupDirs(rel, root);
  return namespaced ? chain : chain.slice(0, 1);
}

/** The row with the smallest finite limit, or the nearest row when none is set. */
export function tightest<T>(rows: T[], limit: (r: T) => number | null): T {
  let best: T | null = null;
  let bestVal = Infinity;
  for (const r of rows) {
    const v = limit(r);
    if (v !== null && Number.isFinite(v) && v < bestVal) {
      bestVal = v;
      best = r;
    }
  }
  return best ?? rows[0];
}

/** Pick one row per level, then keep the one whose limit binds us. */
async function tightestLevel<R>(
  dirs: string[],
  read: (dir: string) => Promise<R>,
  limit: (r: R) => number | null,
): Promise<R | null> {
  const rows = await Promise.all(dirs.map(read));
  return rows.length ? tightest(rows, limit) : null;
}

/**
 * cgroup v1 blkio counters, e.g. "259:2 Read 0\n259:2 Write 4096". Only Read and
 * Write are charged: Sync/Async/Discard split the same bytes another way and
 * Total repeats them, so summing every row would count the traffic twice.
 */
export function parseBlkioBytes(text: string | null): { read: number; written: number } | null {
  if (!text) {
    return null;
  }
  let read = 0;
  let written = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const m = /\s(Read|Write)\s+(\d+)\s*$/.exec(line.trim());
    if (!m) {
      continue;
    }
    seen = true;
    if (m[1] === 'Read') {
      read += Number(m[2]);
    } else {
      written += Number(m[2]);
    }
  }
  return seen ? { read, written } : null;
}

/**
 * v1 reports `memory.memsw.*` as memory *plus* swap, so the swap figures have to
 * be differences rather than the file's own value: a 125 GB box with a 250 GB
 * memsw limit has a 125 GB swap budget, not a 250 GB one.
 */
export function memswSwap(memLimit: number | null, memswLimit: number | null): number | null {
  if (memswLimit === null) {
    return null;
  }
  return memLimit === null ? memswLimit : Math.max(0, memswLimit - memLimit);
}

/**
 * Where to look for our own cgroup. {@link readCGroup} fills this in from the
 * live system; a test can point it at a fixture tree, which is the only way to
 * pin the chain rules for layouts this particular machine does not have.
 */
export interface CGroupSource {
  /** The cgroup mount to read: `/sys/fs/cgroup`, or the hierarchy root under v1. */
  root: string;
  /** Our path(s), as reported by /proc/self/cgroup. */
  self: { v2: string; v1: Record<string, string> };
  /** True when the mount is namespaced, i.e. only shows our own subtree. */
  namespaced: boolean;
  /** True for a unified (v2) hierarchy, false for the per-controller v1 layout. */
  unified: boolean;
}

export async function readCGroup(): Promise<CGroupInfo> {
  const [self, namespaced, controllers] = await Promise.all([
    selfPaths(),
    initContainer(),
    readFirst([`${CG_ROOT}/cgroup.controllers`]),
  ]);
  return readCGroups({ root: CG_ROOT, self, namespaced, unified: controllers !== null });
}

/**
 * Design pattern: Strategy, selected by the hierarchy actually mounted here.
 *
 * v1 and v2 answer the same two questions out of completely different files,
 * and every past bug in this module came from one layout's file name, unit or
 * namespace rule leaking into the other, so the answers live apart and share only
 * the pure helpers above.
 */
export async function readCGroups(src: CGroupSource): Promise<CGroupInfo> {
  return src.unified ? readUnified(src) : readLegacy(src);
}

/** Which cgroup we are, as far as the mount can tell, plus "nothing found". */
function baseInfo(src: CGroupSource): CGroupInfo {
  const info = emptyCGroup();
  info.path = src.self.v2 || Object.values(src.self.v1)[0] || '';
  return info;
}

// Two questions, two different answers, and mixing them is what makes a
// container report either the host or nothing:
//  - the *budget* is the tightest finite limit anywhere on our level chain,
//    because the kernel enforces every ancestor's limit on us;
//  - the *usage* belongs to the nearest level that reports it, because a
//    higher level also counts processes that are not ours.

/** cgroup v2 (unified hierarchy): one directory, the files sit in it directly. */
async function readUnified(src: CGroupSource): Promise<CGroupInfo> {
  const { root, namespaced } = src;
  const v2 = src.self.v2 || '/';
  const info = baseInfo(src);
  info.version = 2;
  const dirs = levelDirs(v2, namespaced, root); // leaf -> ... -> mount root, gated

  const mem = await tightestLevel(dirs, async (d) => ({
    max: parseBytes(await readText(`${d}/memory.max`)),
  }), (r) => r.max);
  info.memLimit = mem ? mem.max : null;

  const swap = await tightestLevel(dirs, async (d) => ({
    max: parseBytes(await readText(`${d}/memory.swap.max`)),
  }), (r) => r.max);
  info.swapLimit = swap ? swap.max : null;

  const cpu = await tightestLevel(dirs, async (d) => ({
    quota: parseCpuMax(await readText(`${d}/cpu.max`)),
  }), (r) => r.quota);
  info.cpuQuota = cpu ? cpu.quota : null;

  const [memCurrent, memStat, swapCurrent, cpuStat] = await Promise.all([
    readFirst(dirs.map((d) => `${d}/memory.current`)),
    readFirst(dirs.map((d) => `${d}/memory.stat`)),
    readFirst(dirs.map((d) => `${d}/memory.swap.current`)),
    readFirst(dirs.map((d) => `${d}/cpu.stat`)),
  ]);
  info.memCurrent = parseBytes(memCurrent);
  info.memAnon = statValue(memStat, 'anon');
  info.memFile = statValue(memStat, 'file');
  info.swapCurrent = parseBytes(swapCurrent);
  info.cpuUsageUsec = statValue(cpuStat, 'usage_usec');
  info.cpuThrottledUsec = statValue(cpuStat, 'throttled_usec');

  // cpuset.cpus.effective already intersects every ancestor, so the leaf is
  // authoritative; walk up the chain only if the leaf exposes none.
  info.cpuSet = parseCpuSet(await readFirst(dirs.map((d) => `${d}/cpuset.cpus.effective`)));

  // Our own process set and io stay at the leaf: the root would describe the
  // whole machine, which is precisely what must not be reported as ours.
  const leaf = dirs[0] ?? root;
  info.procs = parseProcs(await readText(`${leaf}/cgroup.procs`));
  const io = parseIoStat(await readText(`${leaf}/io.stat`));
  if (io) {
    info.ioRead = io.read;
    info.ioWritten = io.written;
  }
  return info;
}

/**
 * cgroup v1 (separate controller mounts). A controller we have no line for
 * cannot be located at all: guessing the mount root would report the whole
 * machine, so only a namespace justifies it.
 */
async function readLegacy(src: CGroupSource): Promise<CGroupInfo> {
  const { root, namespaced } = src;
  const info = baseInfo(src);
  if (Object.keys(src.self.v1).length === 0) {
    return info;
  }
  info.version = 1;
  const memRel = src.self.v1.memory;
  const cpuRel = src.self.v1.cpu ?? src.self.v1['cpu,cpuacct'];
  const acctRel = src.self.v1.cpuacct ?? src.self.v1['cpu,cpuacct'];
  const setRel = src.self.v1.cpuset;
  const blkRel = src.self.v1.blkio ?? acctRel;
  const memDirs = levelDirs(memRel, namespaced, `${root}/memory`);
  const cpuDirs = levelDirs(cpuRel, namespaced, `${root}/cpu`);
  const acctDirs = levelDirs(acctRel, namespaced, `${root}/cpuacct`);
  const setDirs = levelDirs(setRel, namespaced, `${root}/cpuset`);
  // Leaf-scoped attributes: without a path from /proc/self/cgroup there is
  // nothing to read, because on a host the mount root is everybody's.
  const leafFiles = (rel: string | undefined, mount: string, files: string[]): Promise<string | null> =>
    rel === undefined && !namespaced
      ? Promise.resolve(null)
      : readFirst(files.flatMap((f) => candidatePaths(rel ?? '', f, namespaced, mount)));

  // One row per memory level. v1 keeps the plain limit and the memory+swap limit
  // in separate files, and each of them binds wherever it is tightest: swap is
  // their difference, so the difference has to be taken between the two *binding*
  // values, not between the two files of one level - a runtime may cap memory on
  // a parent slice and the combined amount on the container itself.
  const memRows = await Promise.all(
    memDirs.map(async (d) => {
      const [lim, memsw] = await Promise.all([
        readText(`${d}/memory.limit_in_bytes`),
        readText(`${d}/memory.memsw.limit_in_bytes`),
      ]);
      return { mem: parseBytes(lim), memsw: parseBytes(memsw) };
    }),
  );
  const memLimit = memRows.length ? tightest(memRows, (r) => r.mem).mem : null;
  const memswLimit = memRows.length ? tightest(memRows, (r) => r.memsw).memsw : null;
  // cpuacct is a different mount, so the CPU counters are read from the level of
  // their own chain rather than from the cpu mount we took the quota at.
  const cpuQuota = await tightestLevel(
    cpuDirs,
    async (d) => {
      const [quota, period] = await Promise.all([
        readText(`${d}/cpu.cfs_quota_us`),
        readText(`${d}/cpu.cfs_period_us`),
      ]);
      return { d, quota: parseCpuMax(`${(quota ?? 'max').trim()} ${(period ?? '0').trim()}`) };
    },
    (r) => r.quota,
  );

  const [memUsage, memstat, memswUsage, acctUsage, cpuStatV1, cpusetV1, procsV1, blk] = await Promise.all([
    readFirst(memDirs.map((d) => `${d}/memory.usage_in_bytes`)),
    readFirst(memDirs.map((d) => `${d}/memory.stat`)),
    readFirst(memDirs.map((d) => `${d}/memory.memsw.usage_in_bytes`)),
    readFirst(acctDirs.map((d) => `${d}/cpuacct.usage`)),
    readFirst(cpuDirs.map((d) => `${d}/cpu.stat`)),
    readFirst(setDirs.map((d) => `${d}/cpuset.cpus`)),
    // Our own process set and io: the leaf, or the mount when the leaf is the
    // mount, and never an ancestor that also holds somebody else.
    leafFiles(memRel, `${root}/memory`, ['cgroup.procs']),
    leafFiles(blkRel, `${root}/blkio`, [
      'blkio.throttle.io_service_bytes_recursive',
      'blkio.throttle.io_service_bytes',
    ]),
  ]);

  info.memLimit = memLimit;
  info.swapLimit = memswSwap(memLimit, memswLimit);
  info.memCurrent = parseBytes(memUsage);
  info.memFile = statValue(memstat, 'total_cache');
  info.memAnon = statValue(memstat, 'total_rss');
  // v1 reports memsw usage as a combined total, so swap usage is the difference.
  const memswBytes = parseBytes(memswUsage);
  if (memswBytes !== null && info.memCurrent !== null) {
    info.swapCurrent = Math.max(0, memswBytes - info.memCurrent);
  }

  info.cpuQuota = cpuQuota ? cpuQuota.quota : null;
  const usageNs = parseBytes(acctUsage);
  info.cpuUsageUsec = usageNs !== null ? Math.floor(usageNs / 1000) : null;
  // v1 names the throttling counter throttled_time and reports it in ns.
  const throttledNs = statValue(cpuStatV1, 'throttled_time');
  info.cpuThrottledUsec = throttledNs !== null ? Math.floor(throttledNs / 1000) : null;
  info.cpuSet = parseCpuSet(cpusetV1);
  info.procs = parseProcs(procsV1);
  const io = parseBlkioBytes(blk);
  if (io) {
    info.ioRead = io.read;
    info.ioWritten = io.written;
  }
  return info;
}

/** Rough container signals that do not depend on a limit being present. */
export async function detectContainer(): Promise<boolean> {
  for (const marker of ['/.dockerenv', '/run/.containerenv', '/dev/.lxc-boot-id']) {
    if (await pathExists(marker)) {
      return true;
    }
  }
  const c1 = await readText('/proc/1/cgroup');
  return c1 !== null && /containerd|kubepods|docker|lxc|podman|libpod/.test(c1);
}

let containerCached: boolean | null = null;

/**
 * Compute the container marker once (async) and cache it: the markers cannot
 * change while we run, and every attribute lookup in {@link readCGroup} needs
 * the answer. Await this before reading {@link inContainer} synchronously.
 */
export async function initContainer(): Promise<boolean> {
  if (containerCached === null) {
    containerCached = await detectContainer();
  }
  return containerCached;
}

/** The cached {@link detectContainer} result; false until {@link initContainer}. */
export function inContainer(): boolean {
  return containerCached ?? false;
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
