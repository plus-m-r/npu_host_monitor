import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCEL_COLUMNS,
  DEFAULT_ACCEL_COLUMNS,
  PROC_COLUMNS,
  accelColHasData,
  nvidiaQueryFields,
  procSources,
  selectCols,
  toColView,
} from '../src/columns';
import { AcceleratorCard } from '../src/accelerators/types';
import { parseNvidiaCsv } from '../src/gpu/parser';

test('procSources: only the extra-file columns cost a /proc read', () => {
  assert.deepEqual([...procSources(['pid', 'cpu', 'mem', 'rss'])], [], 'all come from stat, free');
  assert.deepEqual([...procSources(['user'])], ['status']);
  assert.deepEqual([...procSources(['swap', 'user'])], ['status'], 'swap shares the status read');
  assert.deepEqual([...procSources(['ioR', 'ioW'])], ['io']);
  assert.deepEqual([...procSources(['cmdline', 'etime'])].sort(), ['cmdline'], 'etime (AGE) is free');
});

test('nvidiaQueryFields: the enabled columns become exactly the CLI field set', () => {
  const def = nvidiaQueryFields(DEFAULT_ACCEL_COLUMNS);
  assert.ok(def.includes('index'), 'index is always queried (it locates the device)');
  assert.ok(def.includes('utilization.gpu'));
  assert.ok(def.includes('memory.used') && def.includes('memory.total'));
  // GPU-only extras nobody asked for in the default set must be absent.
  assert.ok(!def.includes('power.limit'), 'plim is not a default column');
  assert.ok(!def.includes('encoder.utilization'));
  assert.ok(!def.includes('fan.speed'));
});

test('nvidiaQueryFields: dropping a column really removes its field', () => {
  const withPower = nvidiaQueryFields(['power']);
  assert.ok(withPower.includes('power.draw'));
  const without = nvidiaQueryFields([]);
  assert.deepEqual(without, ['index'], 'nothing else requested');
  // A GPU-only column must not leak into the query when only its kind excludes it.
  const gpuOnly = nvidiaQueryFields(['plim', 'enc']);
  assert.ok(gpuOnly.includes('power.limit') && gpuOnly.includes('encoder.utilization'));
});

test('nvidiaQueryFields: output order is deterministic (registry order, then index)', () => {
  const a = nvidiaQueryFields(['power', 'temp', 'name']);
  const b = nvidiaQueryFields(['name', 'temp', 'power']);
  assert.deepEqual(a, b, 'config order must not shuffle the CLI field list');
});

test('selectCols: resolves ids in config order and drops unknown ones', () => {
  const picked = selectCols(PROC_COLUMNS, ['rss', 'pid', 'does-not-exist']);
  assert.deepEqual(picked.map((c) => c.id), ['rss', 'pid']);
});

test('toColView: strips collection metadata but keeps kinds for per-vendor filtering', () => {
  const user = toColView(PROC_COLUMNS.find((c) => c.id === 'user')!);
  assert.equal(user.label, 'User');
  assert.equal((user as unknown as Record<string, unknown>).src, undefined, 'src must not cross the webview boundary');
  const aiCore = toColView(ACCEL_COLUMNS.find((c) => c.id === 'aiCore')!);
  assert.deepEqual(aiCore.kinds, ['npu']);
});

test('accelColHasData: a device-only column is kept only when some card reports it', () => {
  const hbm = ACCEL_COLUMNS.find((c) => c.id === 'hbm')!;
  const gpu: AcceleratorCard[] = [{ kind: 'gpu', id: 0, memUsed: 10 }];
  const npu: AcceleratorCard[] = [{ kind: 'npu', id: 0, hbmUsed: 5, hbmTotal: 64 }];
  assert.equal(accelColHasData(hbm, gpu as unknown as Array<Record<string, unknown>>), false);
  assert.equal(accelColHasData(hbm, npu as unknown as Array<Record<string, unknown>>), true);
  const dev = ACCEL_COLUMNS.find((c) => c.id === 'dev')!;
  assert.equal(accelColHasData(dev, []), true, 'the device id column is always present');
});

test('parseNvidiaCsv: parses positionally against a custom (reduced) field list', () => {
  const fields = ['index', 'utilization.gpu', 'fan.speed'];
  const cards = parseNvidiaCsv('0, 55, 30', fields);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 0);
  assert.equal(cards[0].utilPct, 55);
  assert.equal(cards[0].fanPct, 30);
  assert.equal(cards[0].name, undefined, 'a field we never queried is not populated');
});
