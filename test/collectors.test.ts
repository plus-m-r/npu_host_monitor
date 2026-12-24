import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpuUsagePct, CpuLine, readCpuRaw } from '../src/collectors/cpu';
import { readMemory } from '../src/collectors/memory';
import { readNetRaw } from '../src/collectors/net';
import { readDiskRaw } from '../src/collectors/disk';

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
const hasProc = (() => {
  try {
    return readCpuRaw().cores.length >= 0 && readNetRaw() !== null;
  } catch {
    return false;
  }
})();

test('readMemory returns positive total on Linux', { skip: !hasProc }, () => {
  const m = readMemory();
  assert.ok(m.total > 0, 'MemTotal should be positive');
  assert.ok(m.used >= 0 && m.used <= m.total);
});

test('readCpuRaw discovers at least one core', { skip: !hasProc }, () => {
  const raw = readCpuRaw();
  assert.ok(raw.aggregate, 'aggregate cpu line should exist');
  assert.ok(raw.cores.length >= 1);
});

test('readNetRaw / readDiskRaw do not throw on real files', { skip: !hasProc }, () => {
  assert.ok(readNetRaw() instanceof Map);
  assert.ok(readDiskRaw() instanceof Map);
});
