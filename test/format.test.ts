import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesSmart, pct1 } from '../src/ui/format';

const GiB = 1024 ** 3;

// Regression guard for the "memory never changes" report: the two readings were
// both real, but a single decimal collapsed them to the same string.
test('bytesSmart: a 9 MB drift on a 2.5 GB value still renders differently', () => {
  const before = bytesSmart(2.5894 * GiB);
  const after = bytesSmart(2.5803 * GiB);
  assert.equal(before, '2.59 GB');
  assert.equal(after, '2.58 GB');
  assert.notEqual(before, after);
});

test('bytesSmart: picks a unit with readable precision per magnitude', () => {
  assert.equal(bytesSmart(1024 ** 4 * 1.5), '1.50 TB');
  assert.equal(bytesSmart(96 * 1024 ** 2), '96.0 MB');
  assert.equal(bytesSmart(64 * 1024), '64 KB');
  assert.equal(bytesSmart(512), '512 B');
});

test('bytesSmart: non-positive and non-finite input degrades to 0 B', () => {
  for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
    assert.equal(bytesSmart(v), '0 B');
  }
});

test('pct1: one decimal so a slow gauge still ticks', () => {
  assert.equal(pct1(16.78), '16.8%');
  assert.equal(pct1(0), '0.0%');
  assert.equal(pct1(Number.NaN), '0.0%');
});
