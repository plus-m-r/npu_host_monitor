import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CGroupInfo,
  cgroupCpuPct,
  cgroupIoRates,
  cgroupThrottlePct,
  candidatePaths,
  cgroupDirs,
  containerMemory,
  emptyCGroup,
  inContainer,
  levelDirs,
  memswSwap,
  parseBlkioBytes,
  parseCpuMax,
  parseCpuSet,
  parseIoStat,
  parseSelfCgroup,
  readCGroup,
  readCGroups,
  resolveScope,
  tightest,
} from '../src/collectors/cgroup';
import { Sampler } from '../src/core/sampler';
import { Snapshot } from '../src/core/types';

const hasProc = fs.existsSync('/proc/meminfo');
const CG_ROOT = '/sys/fs/cgroup';
const GiB = 1024 ** 3;

/** A cgroup reading with everything neutral, then overridden per test. */
function cg(over: Partial<CGroupInfo>): CGroupInfo {
  return { ...emptyCGroup(), version: 2, path: '/', ...over };
}

test('parseSelfCgroup understands both layouts', () => {
  const v2 = parseSelfCgroup('0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.scope\n');
  assert.equal(v2.v2, '/user.slice/user-1000.slice/user@1000.service/app.slice/x.scope');
  assert.deepEqual(v2.v1, {});

  const v1 = parseSelfCgroup('4:memory:/kubepods/besteffort/pod123\n11:cpu,cpuacct:/kubepods/besteffort/pod123\n0::/\n');
  assert.equal(v1.v2, '/');
  assert.equal(v1.v1.memory, '/kubepods/besteffort/pod123');
  assert.equal(v1.v1['cpu,cpuacct'], '/kubepods/besteffort/pod123');

  assert.deepEqual(parseSelfCgroup('garbage'), { v2: '', v1: {} });
});

test('parseCpuSet expands ranges and rejects junk', () => {
  assert.deepEqual(parseCpuSet('0-3,8,10-11'), [0, 1, 2, 3, 8, 10, 11]);
  assert.deepEqual(parseCpuSet('2'), [2]);
  assert.equal(parseCpuSet('all'), null);
  assert.equal(parseCpuSet(''), null);
  assert.equal(parseCpuSet('5-2'), null);
});

test('parseCpuMax turns quota/period into a core count', () => {
  assert.equal(parseCpuMax('400000 100000'), 4);
  assert.equal(parseCpuMax('75000 100000'), 0.75);
  assert.equal(parseCpuMax('max 100000'), null);
  assert.equal(parseCpuMax('-1 100000'), null);
  assert.equal(parseCpuMax('garbage'), null);
});

test('parseIoStat sums rbytes/wbytes across devices', () => {
  const io = parseIoStat('8:16 rbytes=4096 wbytes=12288 rios=1 wios=2\n259:0 rbytes=1024 wbytes=0 rios=1 wios=0\n');
  assert.deepEqual(io, { read: 5120, written: 12288 });
  assert.equal(parseIoStat('259:0 rios=1 wios=1'), null);
  assert.equal(parseIoStat(null), null);
});

test('cgroupDirs walks leaf -> ancestors -> mount root', () => {
  assert.deepEqual(
    cgroupDirs('/kubepods.slice/podX.slice/containerY.scope', '/sys/fs/cgroup'),
    [
      '/sys/fs/cgroup/kubepods.slice/podX.slice/containerY.scope',
      '/sys/fs/cgroup/kubepods.slice/podX.slice',
      '/sys/fs/cgroup/kubepods.slice',
      '/sys/fs/cgroup',
    ],
  );
  // A private cgroup namespace reports "/": the mount root already is us.
  assert.deepEqual(cgroupDirs('/', '/sys/fs/cgroup'), ['/sys/fs/cgroup']);
});

test('tightest keeps the level that binds us, the nearest one when none does', () => {
  // The leaf is unlimited ("max" -> null); two levels up something imposes 125 GB.
  const rows = [{ d: '/leaf', max: null }, { d: '/pod', max: 125 * GiB }, { d: '/root', max: null }];
  assert.equal(tightest(rows, (r) => r.max).d, '/pod');

  // When nothing is limited, fall back to the leaf (never the whole-machine root).
  const none = [{ d: '/leaf', max: null }, { d: '/root', max: null }];
  assert.equal(tightest(none, (r) => r.max).d, '/leaf');

  // The tightest of several finite limits wins.
  const two = [{ d: '/a', max: 8 * GiB }, { d: '/b', max: 4 * GiB }];
  assert.equal(tightest(two, (r) => r.max).d, '/b');
});

test('levelDirs walks ancestors only inside a cgroup namespace', () => {
  const chain = levelDirs('/kubepods.slice/podX.slice/app.scope', true, CG_ROOT);
  assert.deepEqual(chain, [
    `${CG_ROOT}/kubepods.slice/podX.slice/app.scope`,
    `${CG_ROOT}/kubepods.slice/podX.slice`,
    `${CG_ROOT}/kubepods.slice`,
    CG_ROOT,
  ]);

  // On a host every level above us also holds other people's processes, so only
  // our own leaf may speak for us.
  assert.deepEqual(levelDirs('/user.slice/user-1000.slice/app.scope', false, CG_ROOT), [
    `${CG_ROOT}/user.slice/user-1000.slice/app.scope`,
  ]);

  // No path at all: a namespaced mount is us, an unnamespaced one is everybody.
  assert.deepEqual(levelDirs(undefined, true, CG_ROOT), [CG_ROOT]);
  assert.deepEqual(levelDirs(undefined, false, CG_ROOT), []);
});

test('parseBlkioBytes charges Read and Write, not the same bytes again', () => {
  const text = [
    '259:2 Read 4096',
    '259:2 Write 8192',
    '259:2 Sync 4096',
    '259:2 Async 8192',
    '259:2 Total 12288',
    '8:0 Read 1024',
  ].join('\n');
  // Sync/Async split the same traffic and Total repeats it; summing rows double counts.
  assert.deepEqual(parseBlkioBytes(text), { read: 5120, written: 8192 });
  assert.equal(parseBlkioBytes('259:2 Discard 0'), null, 'nothing we charge');
  assert.equal(parseBlkioBytes(''), null);
  assert.equal(parseBlkioBytes(null), null);
});

test('memswSwap turns a combined v1 limit into a swap budget', () => {
  assert.equal(memswSwap(125 * GiB, 250 * GiB), 125 * GiB, 'memsw counts memory *and* swap');
  assert.equal(memswSwap(250 * GiB, 250 * GiB), 0, 'no swap headroom at all');
  assert.equal(memswSwap(null, 250 * GiB), 250 * GiB, 'with no memory ceiling, memsw is the answer');
  assert.equal(memswSwap(125 * GiB, null), null, 'no memsw file means swap is not accounted');
});

// The layouts below are fabricated on purpose: the machine running the tests has
// exactly one cgroup layout, and every bug these rules encode lives in one of the
// others. `fixture` writes a cgroup tree, `readCGroups` then reads it as if it
// were /sys/fs/cgroup.
function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-cg-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

test('v2 finds a limit set on a parent slice and keeps the usage as ours', async () => {
  const leaf = 'kubepods.slice/kubepods-besteffort.slice/podX.slice/app.scope';
  const root = fixture({
    // The budget was imposed by the runtime three levels up; our own cgroup says
    // "max", which is precisely what used to be read as "the whole machine is ours".
    'kubepods.slice/memory.max': String(32 * GiB),
    [`${leaf}/memory.max`]: 'max',
    [`${leaf}/cpu.max`]: 'max 100000',
    'kubepods.slice/kubepods-besteffort.slice/podX.slice/cpu.max': '200000 100000',
    // Usage exists at both levels: ours is the leaf, the ancestor also counts neighbours.
    [`${leaf}/memory.current`]: String(4 * GiB),
    'kubepods.slice/memory.current': String(900 * GiB),
    [`${leaf}/memory.stat`]: `anon ${3 * GiB}\nfile ${1 * GiB}\n`,
    [`${leaf}/cpu.stat`]: 'usage_usec 5000000\nthrottled_usec 250000\n',
    // Only the ancestor is delegated for io and processes: neither may be adopted.
    'kubepods.slice/io.stat': '259:0 rbytes=999999 wbytes=999999 rios=1 wios=1\n',
    'kubepods.slice/cgroup.procs': '1\n2\n3\n',
    [`${leaf}/cgroup.procs`]: '41\n42\n',
    'kubepods.slice/cpuset.cpus.effective': '0-3',
  });
  const g = await readCGroups({
    root,
    self: parseSelfCgroup(`0::/kubepods.slice/kubepods-besteffort.slice/podX.slice/app.scope\n`),
    namespaced: true,
    unified: true,
  });
  assert.equal(g.version, 2);
  assert.equal(g.memLimit, 32 * GiB, 'the ancestor limit binds us');
  assert.equal(g.memCurrent, 4 * GiB, 'usage comes from the nearest level, not the ancestor');
  assert.equal(g.cpuQuota, 2);
  assert.equal(g.cpuUsageUsec, 5_000_000);
  assert.equal(g.cpuThrottledUsec, 250_000);
  assert.equal(g.memAnon, 3 * GiB);
  assert.equal(g.memFile, 1 * GiB);
  assert.deepEqual(g.procs, [41, 42], 'the process set stays ours');
  assert.equal(g.ioRead, null, 'an ancestor io.stat is not our traffic');
  assert.deepEqual(g.cpuSet, [0, 1, 2, 3], 'cpuset.cpus.effective is already intersected');
  fs.rmSync(root, { recursive: true, force: true });
});

test('v2 on a host never adopts the unified root as its own budget', async () => {
  const root = fixture({
    'memory.max': String(1004 * GiB),
    'memory.current': String(700 * GiB),
    'cpu.max': '4000000 100000',
    'cgroup.procs': '1\n2\n3\n',
    'io.stat': '259:0 rbytes=26214400 wbytes=0 rios=1 wios=0\n',
    // Our own session scope has nothing delegated.
    'user.slice/user-1000.slice/app.scope/memory.max': 'max',
  });
  const g = await readCGroups({
    root,
    self: parseSelfCgroup('0::/user.slice/user-1000.slice/app.scope\n'),
    namespaced: false,
    unified: true,
  });
  assert.equal(g.version, 2);
  assert.equal(g.memLimit, null, 'the machine limit is not our limit');
  assert.equal(g.cpuQuota, null);
  assert.equal(g.memCurrent, null, 'the machine total is not our usage');
  assert.equal(g.procs, null, 'the machine process list is not ours');
  assert.equal(g.ioRead, null);
  assert.equal(resolveScope(g, 64, 1004 * GiB).confined, false, 'so this stays a host session');
  fs.rmSync(root, { recursive: true, force: true });
});

test('v1 reads per-controller mounts, combined memsw and real blkio files', async () => {
  // Our own cgroup, and the limit that was set one level above it.
  const rel = '/docker/abc';
  const unlimited = String(2 ** 63 - 4096);
  const root = fixture({
    'memory/docker/memory.limit_in_bytes': String(8 * GiB),
    'memory/docker/abc/memory.limit_in_bytes': unlimited,
    'memory/docker/abc/memory.memsw.limit_in_bytes': String(16 * GiB),
    'memory/docker/memory.usage_in_bytes': String(7 * GiB),
    'memory/docker/abc/memory.usage_in_bytes': String(3 * GiB),
    'memory/docker/abc/memory.memsw.usage_in_bytes': String(3500 * 1024 * 1024),
    'memory/docker/abc/memory.stat': `total_rss ${2 * GiB}\ntotal_cache ${1 * GiB}\n`,
    'memory/docker/cgroup.procs': '1\n2\n3\n4\n',
    'memory/docker/abc/cgroup.procs': '41\n42\n',
    'cpu/docker/cpu.cfs_quota_us': '800000',
    'cpu/docker/cpu.cfs_period_us': '100000',
    'cpu/docker/abc/cpu.cfs_quota_us': '-1',
    'cpu/docker/abc/cpu.stat': 'nr_periods 100\nthrottled_time 5000000000\n',
    'cpuacct/docker/abc/cpuacct.usage': '1234567890',
    'cpuset/docker/abc/cpuset.cpus': '0-3',
    // The v1 io file is named blkio.throttle.io_service_bytes and reads "MAJ:MIN Read N".
    'blkio/docker/abc/blkio.throttle.io_service_bytes': '259:2 Read 4096\n259:2 Write 8192\n259:2 Total 12288\n',
  });
  const g = await readCGroups({
    root,
    self: parseSelfCgroup(
      [`4:memory:${rel}`, `3:cpu,cpuacct:${rel}`, `2:cpuset:${rel}`, `1:blkio:${rel}`].join('\n'),
    ),
    namespaced: true,
    unified: false,
  });
  assert.equal(g.version, 1);
  assert.equal(g.memLimit, 8 * GiB, 'the parent limit binds an unlimited container cgroup');
  assert.equal(g.memCurrent, 3 * GiB);
  assert.equal(g.swapLimit, 8 * GiB, 'memsw 16 GB minus the 8 GB memory limit');
  assert.equal(g.swapCurrent, 428 * 1024 * 1024, 'combined usage minus memory usage');
  assert.equal(g.cpuQuota, 8);
  assert.equal(g.cpuUsageUsec, 1_234_567, 'cpuacct.usage is ns');
  assert.equal(g.cpuThrottledUsec, 5_000_000, 'throttled_time is ns too');
  assert.deepEqual(g.cpuSet, [0, 1, 2, 3]);
  assert.deepEqual(g.procs, [41, 42]);
  assert.equal(g.ioRead, 4096);
  assert.equal(g.ioWritten, 8192);
  fs.rmSync(root, { recursive: true, force: true });
});

test('v1 without a controller line reads nothing rather than the mount', async () => {
  const root = fixture({
    'memory/memory.limit_in_bytes': String(8 * GiB),
    'memory/cgroup.procs': '1\n2\n3\n',
    'blkio/blkio.throttle.io_service_bytes': '259:2 Read 4096\n259:2 Write 8192\n',
  });
  // A controller we have no line for cannot be located at all: guessing its mount
  // root would report the whole machine. (A line of "/" is the other case: there
  // the mount genuinely is our own cgroup, which is what candidatePaths encodes.)
  const g = await readCGroups({ root, self: parseSelfCgroup('1:cpuset:/\n'), namespaced: false, unified: false });
  assert.equal(g.version, 1);
  assert.equal(g.memLimit, null, 'no memory line means no memory controller to read');
  assert.equal(g.ioRead, null, 'no blkio line means no io to attribute');
  assert.equal(g.procs, null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('candidatePaths never lets a host read the root cgroup as its own', () => {
  const host = candidatePaths('/user.slice/user-1000.slice/app.scope', 'io.stat', false, '/sys/fs/cgroup');
  assert.deepEqual(host, ['/sys/fs/cgroup/user.slice/user-1000.slice/app.scope/io.stat']);

  // Inside a namespace the mount root *is* us, so it may stand in for a path
  // the host wrote but that does not exist here.
  assert.deepEqual(candidatePaths('/docker/abc', 'memory.current', true, '/sys/fs/cgroup'), [
    '/sys/fs/cgroup/docker/abc/memory.current',
    '/sys/fs/cgroup/memory.current',
  ]);

  // Already at the root: there is nothing else to ask.
  assert.deepEqual(candidatePaths('/', 'cpu.max', false, '/sys/fs/cgroup'), ['/sys/fs/cgroup/cpu.max']);
  assert.deepEqual(candidatePaths('', 'cpu.max', false, '/sys/fs/cgroup'), ['/sys/fs/cgroup/cpu.max']);
});

test('resolveScope keeps an unbounded host session host-wide', () => {
  const sc = resolveScope(cg({ memLimit: null, cpuQuota: null, cpuSet: null }), 22, 16 * GiB);
  assert.equal(sc.confined, false);
  assert.equal(sc.kind, 'host');
  assert.equal(sc.cores, 22);
  assert.match(sc.detail, /whole host/);
});

test('resolveScope confines on a CPU quota, memory limit or narrow cpuset', () => {
  const byQuota = resolveScope(cg({ cpuQuota: 0.75 }), 22, 16 * GiB);
  assert.equal(byQuota.confined, true);
  assert.equal(byQuota.cores, 0.75, 'a quota is a fractional core budget');
  assert.match(byQuota.detail, /0\.75 CPU quota/);

  const byMem = resolveScope(cg({ memLimit: 8 * GiB }), 22, 16 * GiB);
  assert.equal(byMem.confined, true);
  assert.equal(byMem.memLimit, 8 * GiB);

  const bySet = resolveScope(cg({ cpuSet: [0, 1, 2, 3] }), 22, 16 * GiB);
  assert.equal(bySet.confined, true);
  assert.equal(bySet.cores, 4);
});

test('resolveScope ignores a cpuset or limit that spans the whole machine', () => {
  const all = Array.from({ length: 22 }, (_, i) => i);
  const sc = resolveScope(cg({ cpuSet: all, memLimit: 32 * GiB, cpuQuota: 40 }), 22, 16 * GiB);
  assert.equal(sc.confined, false, 'nothing is actually restricted');
});

test('resolveScope still confines an unlimited container but says so', () => {
  const sc = resolveScope(cg({ memCurrent: 20 * 1024 * 1024, cpuUsageUsec: 1000 }), 22, 16 * GiB, {
    containerHint: true,
  });
  assert.equal(sc.confined, true);
  assert.equal(sc.memLimit, null);
  assert.match(sc.detail, /unlimited, host totals apply/);
});

test('resolveScope honours the explicit modes', () => {
  const g = cg({ cpuQuota: 2, memLimit: GiB });
  assert.equal(resolveScope(g, 22, 16 * GiB, { mode: 'host' }).confined, false);
  assert.equal(resolveScope(g, 22, 16 * GiB, { mode: 'container' }).confined, true);
  assert.equal(resolveScope(emptyCGroup(), 22, 16 * GiB, { mode: 'container' }).confined, false, 'no cgroup fs at all');
});

test('containerMemory reports anon as used and cache separately', () => {
  const g = cg({
    memLimit: 320 * 1024 * 1024,
    memCurrent: 300 * 1024 * 1024,
    memAnon: 120 * 1024 * 1024,
    memFile: 180 * 1024 * 1024,
    swapLimit: 512 * 1024 * 1024,
    swapCurrent: 8 * 1024 * 1024,
  });
  const sc = resolveScope(g, 22, 16 * GiB);
  const m = containerMemory(g, sc);
  assert.ok(m);
  assert.equal(m!.total, sc.memLimit, 'the budget replaces MemTotal inside a cgroup');
  assert.equal(m!.used, 120 * 1024 * 1024);
  assert.equal(m!.cache, 180 * 1024 * 1024);
  assert.equal(m!.free, m!.total - m!.used);
  assert.equal(m!.swapTotal, 512 * 1024 * 1024);
  assert.equal(m!.swapUsed, 8 * 1024 * 1024);
  assert.ok(m!.used + m!.cache <= m!.total + 1, 'charged memory cannot exceed the limit');
});

test('containerMemory falls back to MemTotal when the cgroup is unbounded', () => {
  const g = cg({ memCurrent: 64 * 1024 * 1024, memAnon: 60 * 1024 * 1024, memFile: 4 * 1024 * 1024 });
  const m = containerMemory(g, resolveScope(g, 22, 16 * GiB, { containerHint: true }));
  assert.ok(m);
  assert.equal(m!.total, 16 * GiB, 'an unlimited container may still use the host total');
  assert.equal(m!.used, 60 * 1024 * 1024);
});

test('containerMemory is null when there is no cgroup budget to use', () => {
  const g = cg({});
  assert.equal(containerMemory(g, resolveScope(g, 22, 16 * GiB)), null, 'nothing confined');
  assert.equal(containerMemory(cg({ memLimit: GiB }), resolveScope(cg({ memLimit: GiB }), 22, 16 * GiB)), null, 'no memory.current');
});

test('cgroupCpuPct measures the quota, not the machine', () => {
  // 1.5 s of CPU burnt over a 2 s window on a 0.75 core quota = fully saturated.
  assert.equal(cgroupCpuPct(0, 1_500_000, 2, 0.75), 100);
  assert.equal(cgroupCpuPct(0, 750_000, 2, 0.75), 50);
  assert.equal(cgroupCpuPct(null, 750_000, 2, 0.75), null, 'first tick has no baseline');
  assert.equal(cgroupCpuPct(1_000_000, 500_000, 2, 0.75), null, 'counter went backwards: cgroup moved');
  assert.equal(cgroupCpuPct(0, 1_000_000, 0, 2), null, 'no elapsed time');
});

test('cgroupThrottlePct reports the share of the interval spent throttled', () => {
  assert.equal(cgroupThrottlePct(0, 500_000, 2), 25);
  assert.equal(cgroupThrottlePct(0, 5_000_000, 2), 100, 'clamped');
  assert.equal(cgroupThrottlePct(null, 1, 2), null);
});

test('cgroupIoRates stays unknown instead of borrowing the host\'s counters', () => {
  assert.deepEqual(
    cgroupIoRates({ ioRead: 1000, ioWritten: 2000 }, { ioRead: 3000, ioWritten: 2000 }, 2),
    { read: 1000, written: 0 },
  );
  assert.equal(cgroupIoRates(null, { ioRead: 1, ioWritten: 1 }, 2), null, 'no baseline yet');
  assert.equal(cgroupIoRates({ ioRead: null, ioWritten: null }, { ioRead: 9, ioWritten: 5 }, 2), null, 'io not delegated');
  assert.equal(cgroupIoRates({ ioRead: 9, ioWritten: 5 }, { ioRead: 3, ioWritten: 5 }, 2), null, 'counter went backwards');
  assert.equal(cgroupIoRates({ ioRead: 1, ioWritten: 1 }, { ioRead: 2, ioWritten: 2 }, 0), null, 'no elapsed time');
});

// Live checks: only structural invariants, because the sandbox may or may not
// be confined and parallel test files make any exact figure a race.
test('readCGroup degrades gracefully instead of throwing', { skip: !hasProc }, async () => {
  const g = await readCGroup();
  assert.ok([0, 1, 2].includes(g.version));
  if (g.version > 0) {
    assert.ok(g.memCurrent === null || g.memCurrent > 0);
    assert.ok(g.cpuQuota === null || g.cpuQuota > 0);
    assert.ok(g.cpuSet === null || g.cpuSet.every((c) => Number.isInteger(c) && c >= 0));
    assert.ok(g.procs === null || g.procs.includes(process.pid), 'our own pid must be in our cgroup');
  }
});

test('readCGroup does not substitute the root cgroup on a host', { skip: !hasProc }, async () => {
  const g = await readCGroup();
  // Inside a namespace the mount root legitimately is us, and on the unified
  // root of a host it describes everybody else, so only test the nested case.
  if (g.version !== 2 || inContainer() || !g.path || g.path === '/') {
    return;
  }
  const dir = path.join(CG_ROOT, g.path);
  if (!fs.existsSync(path.join(dir, 'memory.current'))) {
    assert.equal(g.memCurrent, null, `${dir} is not delegated: the root total is not ours`);
  }
  if (!fs.existsSync(path.join(dir, 'io.stat'))) {
    assert.equal(g.ioRead, null, 'no io.stat of our own means no io accounting');
  }
  if (!fs.existsSync(path.join(dir, 'cgroup.procs'))) {
    assert.equal(g.procs, null, 'cgroup.procs must come from our own slice');
  }
});

test('Sampler always emits a usable scope, host or confined', { skip: !hasProc }, async () => {
  const snaps: Snapshot[] = [];
  const sampler = new Sampler(
    {
      refreshIntervalSec: 60,
      historyPoints: 5,
      npuEnabled: false,
      npuCommand: 'npu-smi',
      gpuEnabled: false,
      gpuCommand: 'nvidia-smi',
      processTop: 3,
      scopeMode: 'auto',
      processColumns: ['pid', 'name', 'cpu', 'mem'],
      accelColumns: [],
      shareSamples: false,
    },
    (s) => snaps.push(s),
  );
  await sampler.refreshNow();
  await sampler.refreshNow();
  const s = snaps[1];
  assert.ok(s.scope, 'every snapshot carries its scope');
  assert.ok(s.scope.cores > 0 && s.scope.hostCores > 0);
  assert.ok(s.cpu.cores <= s.cpu.hostCores, 'a container budget cannot exceed the machine');
  if (s.scope.confined) {
    assert.equal(s.cpu.cores, s.scope.cores);
    assert.ok(s.scope.host, 'a confined snapshot must still show the host reference');
  }
});

test('a confined snapshot blanks disk io when the cgroup accounts none', { skip: !hasProc }, async () => {
  const g = await readCGroup();
  if (g.version !== 2 || inContainer() || !g.path || g.path === '/') {
    return; // only the host case can be asserted without fabricating a container
  }
  const snaps: Snapshot[] = [];
  const sampler = new Sampler(
    {
      refreshIntervalSec: 60,
      historyPoints: 5,
      npuEnabled: false,
      npuCommand: 'npu-smi',
      gpuEnabled: false,
      gpuCommand: 'nvidia-smi',
      processTop: 0,
      scopeMode: 'container',
      processColumns: ['pid', 'name', 'cpu', 'mem'],
      accelColumns: [],
      shareSamples: false,
    },
    (s) => snaps.push(s),
  );
  await sampler.refreshNow();
  await sampler.refreshNow();
  const s = snaps[snaps.length - 1];
  if (!s.scope.confined) {
    return; // nothing readable about our cgroup: the test cannot claim anything
  }
  assert.deepEqual(s.disk.devices, [], 'per-device diskstats describe the machine, not us');
  if (g.ioRead === null) {
    assert.equal(s.disk.readRate, null, 'no io.stat means no figure, not the host total');
    assert.equal(s.disk.writeRate, null);
  } else {
    assert.ok(s.disk.readRate === null || s.disk.readRate >= 0);
  }
});

test('scopeMode host suppresses cgroup accounting entirely', { skip: !hasProc }, async () => {
  const snaps: Snapshot[] = [];
  const sampler = new Sampler(
    {
      refreshIntervalSec: 60,
      historyPoints: 5,
      npuEnabled: false,
      npuCommand: 'npu-smi',
      gpuEnabled: false,
      gpuCommand: 'nvidia-smi',
      processTop: 0,
      scopeMode: 'host',
      processColumns: ['pid', 'name', 'cpu', 'mem'],
      accelColumns: [],
      shareSamples: false,
    },
    (s) => snaps.push(s),
  );
  await sampler.refreshNow();
  await sampler.refreshNow();
  const s = snaps[1];
  assert.equal(s.scope.confined, false);
  assert.equal(s.cpu.cores, s.cpu.hostCores);
  assert.equal(s.memory.origin, 'meminfo');
});
