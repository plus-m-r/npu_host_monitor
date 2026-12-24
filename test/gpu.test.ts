import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { parseNvidiaCsv } from '../src/gpu/parser';
import { meanUtil } from '../src/accelerators/types';

const MiB = 1024 * 1024;
const FIX = path.join(__dirname, '..', '..', 'test', 'fixtures');
const read = (f: string) => fs.readFileSync(path.join(FIX, f), 'utf8');

test('nvidia-smi CSV: parses index, name, util, memory, temp, power, bus', () => {
  const cards = parseNvidiaCsv(read('nvidia-smi.txt'));
  assert.equal(cards.length, 3);
  const g0 = cards[0];
  assert.equal(g0.kind, 'gpu');
  assert.equal(g0.id, 0);
  assert.equal(g0.name, 'NVIDIA A100-SXM4-80GB');
  assert.equal(g0.utilPct, 45);
  assert.equal(g0.memUsed, 34567 * MiB);
  assert.equal(g0.memTotal, 81920 * MiB);
  assert.equal(g0.tempC, 65);
  assert.equal(g0.powerW, 250.5);
  assert.equal(g0.busId, '00000000:3b:00.0');
});

test('nvidia-smi CSV: [N/A] / [Not Supported] become undefined, not NaN', () => {
  const cards = parseNvidiaCsv(read('nvidia-smi.txt'));
  const g2 = cards[2];
  assert.equal(g2.tempC, undefined);
  assert.equal(g2.powerW, undefined);
  assert.equal(g2.utilPct, 0);
});

test('meanUtil averages utilisation across cards', () => {
  const cards = parseNvidiaCsv(read('nvidia-smi.txt'));
  assert.equal(meanUtil(cards), (45 + 12 + 0) / 3);
});

test('empty / header-only output yields no cards', () => {
  assert.equal(parseNvidiaCsv('').length, 0);
  assert.equal(parseNvidiaCsv('ERROR: No running NVIDIA process').length, 0);
});
