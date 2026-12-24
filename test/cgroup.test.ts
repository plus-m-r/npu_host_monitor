import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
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
  parseCpuMax,
  parseCpuSet,
  parseIoStat,
  parseSelfCgroup,
  readCGroup,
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

test('tightest picks the binding limit on an ancestor, not the leaf', () => {
  // The leaf is unlimited ("max" -> null); the pod slice 6 rows up imposes 125 GB.
  const rows = [
    { d: '/leaf', max: null, cur: 1 },
    { d: '/pod', max: 125 * GiB, cur: 40 * GiB },
    { d: '/root', max: null, cur: 999 },
  ];
  const level = tightest(rows, (r) => r.max);
  assert.equal(level.d, '/pod', 'the ancestor that actually limits us');
  assert.equal(level.max, 125 * GiB);
  assert.equal(level.cur, 40 * GiB, 'usage is charged at the same level as the limit');

  // When nothing is limited, fall back to the leaf (never the whole-machine root).
  const none = [{ d: '/leaf', max: null, cur: 5 }, { d: '/root', max: null, cur: 999 }];
  assert.equal(tightest(none, (r) => r.max).d, '/leaf');

  // The tightest of several finite limits wins.
  const two = [{ d: '/a', max: 8 * GiB }, { d: '/b', max: 4 * GiB }];
  assert.equal(tightest(two, (r) => r.max).d, '/b');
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
