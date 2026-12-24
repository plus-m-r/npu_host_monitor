import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOCK_TICKS,
  PAGE_BYTES,
  UserNames,
  indexProcesses,
  parseStat,
  readProcRaw,
  topProcesses,
} from '../src/collectors/process';
import { ProcSample, Snapshot } from '../src/core/types';
import { Sampler } from '../src/core/sampler';

// Field N of /proc/<pid>/stat sits at index N-3 after the closing ')'.
function statLine(pid: number, comm: string, utime: number, stime: number, rssPages: number): string {
  const f: Array<string | number> = new Array(40).fill(0);
  f[0] = 'S';
  f[1] = 1;
  f[11] = utime;
  f[12] = stime;
  f[21] = rssPages;
  return `${pid} (${comm}) ${f.join(' ')}`;
}

function sample(pid: number, name: string, cpuTicks: number, rss: number): ProcSample {
  return { pid, name, cpuTicks, rss };
}

test('parseStat: comm with spaces and parentheses, utime+stime and RSS pages', () => {
  const s = parseStat(4242, statLine(4242, 'weird (app) name', 300, 200, 10));
  assert.ok(s);
  assert.equal(s!.pid, 4242);
  assert.equal(s!.name, 'weird (app) name');
  assert.equal(s!.cpuTicks, 500);
  assert.equal(s!.rss, 10 * PAGE_BYTES);
});

test('parseStat: rejects a line without a comm field', () => {
  assert.equal(parseStat(1, 'garbage without parens'), null);
});

test('topProcesses: CPU% is delta ticks / HZ / dt, 100% = one core', () => {
  const prev = indexProcesses([sample(1, 'burner', 0, PAGE_BYTES), sample(2, 'idle', 0, PAGE_BYTES)]);
  // 200 ticks consumed in 2 s -> exactly one core busy.
  const cur = [sample(1, 'burner', 200, 2 * PAGE_BYTES), sample(2, 'idle', 0, PAGE_BYTES)];
  const rows = topProcesses(prev, cur, { limit: 5, memTotal: 100 * 2 * PAGE_BYTES, dt: 2 }, new UserNames());
  const burner = rows.find((r) => r.pid === 1)!;
  assert.equal(burner.cpuPct, 100);
  assert.equal(burner.memPct, 1);
});

test('topProcesses: keeps memory hogs that never appear in the CPU ranking', () => {
  const prev = indexProcesses([sample(1, 'burn', 0, PAGE_BYTES), sample(2, 'leak', 0, 900 * PAGE_BYTES)]);
  const cur = [sample(1, 'burn', CLOCK_TICKS * 4, PAGE_BYTES), sample(2, 'leak', 0, 900 * PAGE_BYTES)];
  const rows = topProcesses(prev, cur, { limit: 1, memTotal: 1000 * PAGE_BYTES, dt: 1 }, new UserNames());
  assert.deepEqual(
    rows.map((r) => r.pid).sort((a, b) => a - b),
    [1, 2],
  );
  assert.equal(rows[0].pid, 1, 'sorted by CPU first');
});

test('topProcesses: recycled pids and limit 0 produce no rows', () => {
  const prev = indexProcesses([sample(7, 'x', 5000, PAGE_BYTES)]);
  const recycled = [sample(7, 'y', 10, PAGE_BYTES)];
  const users = new UserNames();
  assert.deepEqual(topProcesses(prev, recycled, { limit: 5, memTotal: 1, dt: 1 }, users), []);
  const fresh = indexProcesses([sample(7, 'x', 0, PAGE_BYTES)]);
  assert.deepEqual(topProcesses(fresh, [sample(7, 'x', 10, PAGE_BYTES)], { limit: 0, memTotal: 1, dt: 1 }, users), []);
});

test('topProcesses: first tick has no baseline, so nothing is ranked', () => {
  const users = new UserNames();
  assert.deepEqual(topProcesses(new Map(), [sample(1, 'a', 10, 1)], { limit: 5, memTotal: 1, dt: 1 }, users), []);
});

// Smoke test against the real procfs; skipped where /proc is absent.
const hasProc = (() => {
  try {
    return readProcRaw().length > 0;
  } catch {
    return false;
  }
})();

test('readProcRaw finds this process and reports sane counters', { skip: !hasProc }, () => {
  const me = readProcRaw().find((p) => p.pid === process.pid);
  assert.ok(me, 'the test process should appear in /proc');
  assert.ok(me!.cpuTicks >= 0);
  assert.ok(me!.rss > 0, 'RSS of a running node process is non-zero');
});

test('Sampler puts the ranked list on every snapshot', { skip: !hasProc }, async () => {
  const snaps: Snapshot[] = [];
  const sampler = new Sampler(
    {
      refreshIntervalSec: 60,
      historyPoints: 5,
      npuEnabled: false,
      npuCommand: 'npu-smi',
      gpuEnabled: false,
      gpuCommand: 'nvidia-smi',
      processTop: 5,
      scopeMode: 'host',
    },
    (s) => snaps.push(s),
  );
  await sampler.refreshNow(); // seeds cumulative counters
  assert.deepEqual(snaps[0].processes, [], 'first tick has no delta yet');
  await sampler.refreshNow();
  assert.ok(snaps[1].processes.length > 0, 'second tick ranks the live process table');
  assert.ok(snaps[1].processes.every((p) => typeof p.cpuPct === 'number' && typeof p.user === 'string'));
});

test('Sampler skips /proc/<pid> work when processTop is 0', { skip: !hasProc }, async () => {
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
    },
    (s) => snaps.push(s),
  );
  await sampler.refreshNow();
  await sampler.refreshNow();
  assert.deepEqual(snaps[1].processes, []);
});
