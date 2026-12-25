import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { cpuUsagePct, CpuLine, readCpuRaw } from '../src/collectors/cpu';
import { parseMeminfo, readMemory } from '../src/collectors/memory';
import { readNetRaw } from '../src/collectors/net';
import { readDiskRaw } from '../src/collectors/disk';
import { Ring } from '../src/core/ring';
import { HistoryPoint } from '../src/core/types';

function hp(ts: number): HistoryPoint {
  return { ts, cpu: 0, memory: 0, npu: -1, gpu: -1, npuMem: -1, gpuMem: -1, netRx: 0, netTx: 0, diskRead: 0, diskWrite: 0 };
}

function line(id: string, over: Partial<CpuLine> = {}): CpuLine {
  return { id, user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0, ...over };
}

test('cpuUsagePct: half busy over the interval is 50%', () => {
  const prev = line('cpu0', { user: 0, idle: 0 });
  const cur = line('cpu0', { user: 50, idle: 50 });
  assert.equal(cpuUsagePct(prev, cur), 50);
});

test('cpuUsagePct: fully idle stays 0', () => {
  const prev = line('cpu0', { idle: 100 });
  const cur = line('cpu0', { idle: 200 });
  assert.equal(cpuUsagePct(prev, cur), 0);
});

test('cpuUsagePct: no elapsed time yields 0, not NaN', () => {
  const a = line('cpu0', { user: 10, idle: 10 });
  assert.equal(cpuUsagePct(a, a), 0);
});

// Smoke tests against the real procfs; skipped where /proc is absent.
const hasProc = existsSync('/proc/stat') && existsSync('/proc/net/dev');

test('readMemory returns positive total on Linux', { skip: !hasProc }, async () => {
  const m = await readMemory();
  assert.ok(m.total > 0, 'MemTotal should be positive');
  assert.ok(m.used >= 0 && m.used <= m.total);
});

// Captured from a real /proc/meminfo; kept literal so the arithmetic is proven
// without racing the live file (other test files run in parallel).
const SAMPLE_MEMINFO = [
  'MemTotal:       16173608 kB',
  'MemFree:        13134508 kB',
  'MemAvailable:   13476560 kB',
  'Buffers:           34308 kB',
  'Cached:           433476 kB',
  'SwapCached:        31248 kB',
  'Active:           964284 kB',
  'Inactive:        1325112 kB',
  'SReclaimable:     200000 kB',
  'Shmem:             60000 kB',
  'SwapTotal:       4194304 kB',
  'SwapFree:        1888428 kB',
  '',
].join('\n');

const K = 1024;

test('parseMeminfo: used is total - MemAvailable, cache nets out Shmem', () => {
  const m = parseMeminfo(SAMPLE_MEMINFO);
  assert.equal(m.total, 16173608 * K);
  assert.equal(m.free, 13134508 * K);
  assert.equal(m.buffers, 34308 * K);
  // htop-style: reclaimable cache and buffers count as available, not as used.
  assert.equal(m.used, (16173608 - 13476560) * K);
  assert.equal(m.cache, (433476 + 200000 - 60000) * K);
  assert.equal(m.swapUsed, (4194304 - 1888428) * K);
  assert.equal(m.swapTotal, 4194304 * K);
});

test('parseMeminfo: kernels without MemAvailable fall back to free+Buffers+Cached', () => {
  const noAvail = SAMPLE_MEMINFO.split('\n').filter((l) => !l.startsWith('MemAvailable')).join('\n');
  const m = parseMeminfo(noAvail);
  assert.equal(m.used, (16173608 - (13134508 + 34308 + 433476)) * K);
});

test('parseMeminfo: an unusable file yields zeroes rather than NaN', () => {
  const m = parseMeminfo('garbage\nMemTotal:  not-a-number kB\n');
  assert.equal(m.total, 0);
  assert.equal(m.used, 0);
});

test('readMemory re-reads the live file rather than serving a cached figure', { skip: !hasProc }, async () => {
  // The point is "never cached", NOT "global used rises": under parallel tests
  // other processes free far more than we allocate, so a direction assertion on
  // MemAvailable is a coin flip. Instead we move real memory and hold it, then
  // require readMemory to agree with a near-simultaneous direct read of the same
  // file. A memoised reader would still return the pre-allocation snapshot and
  // diverge from the live file by roughly our footprint (256 MB >> 64 MB), while
  // two live reads microseconds apart cannot drift that far even under load.
  await readMemory(); // seed: the value a stale cache would keep returning
  const hold = Buffer.alloc(256 * 1024 * 1024, 1);
  let sum = 0;
  for (let i = 0; i < hold.length; i += 4096) {
    sum += hold[i]; // touch every page so the kernel really commits them
  }
  const viaReader = (await readMemory()).used;
  const viaFile = parseMeminfo(readFileSync('/proc/meminfo', 'utf8')).used;
  assert.ok(sum > 0);
  assert.ok(
    Math.abs(viaReader - viaFile) <= 64 * 1024 * 1024,
    `readMemory must track the live file, not a cached value (${viaReader} vs ${viaFile})`,
  );
});

test('readCpuRaw discovers at least one core', { skip: !hasProc }, async () => {
  const raw = await readCpuRaw();
  assert.ok(raw.aggregate, 'aggregate cpu line should exist');
  assert.ok(raw.cores.length >= 1);
});

test('readNetRaw / readDiskRaw do not throw on real files', { skip: !hasProc }, async () => {
  assert.ok((await readNetRaw()) instanceof Map);
  assert.ok((await readDiskRaw()) instanceof Map);
});

test('Ring holds a fixed capacity and evicts the oldest point', () => {
  const r = new Ring(3);
  for (let i = 1; i <= 10; i++) {
    r.push(hp(i));
  }
  assert.equal(r.size, 3);
  assert.deepEqual(r.all().map((p) => p.ts), [8, 9, 10]); // newest kept, oldest dropped
});

test('Ring with capacity 0 stores nothing (history disabled)', () => {
  const r = new Ring(0);
  r.push(hp(1));
  assert.equal(r.size, 0);
});
