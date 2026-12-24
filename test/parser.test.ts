import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { parseInfo, meanAiCore } from '../src/npu/parser';

const MB = 1024 * 1024;
const FIX = path.join(__dirname, '..', '..', 'test', 'fixtures');
const read = (f: string) => fs.readFileSync(path.join(FIX, f), 'utf8');

test('910B: two device rows, memory + HBM fractions, header not mistaken for data', () => {
  const cards = parseInfo(read('npu-smi-910b.txt'));
  assert.equal(cards.length, 2, 'should find exactly two devices, not the header/process rows');
  const [c6, c7] = cards;
  assert.equal(c6.id, 6);
  assert.equal(c6.name, '910B2');
  assert.equal(c6.health, 'OK');
  assert.equal(c6.powerW, 98.7);
  assert.equal(c6.tempC, 46);
  assert.equal(c6.aiCorePct, 0);
  assert.equal(c6.busId, '0000:82:00.0');
  assert.equal(c6.hbmUsed, 3330 * MB);
  assert.equal(c6.hbmTotal, 65536 * MB);
  assert.equal(c6.memUsed, 0);
  assert.equal(c7.id, 7);
});

test('950DT: single HBM fraction is treated as HBM, AICore parsed', () => {
  const cards = parseInfo(read('npu-smi-950dt.txt'));
  assert.equal(cards.length, 2);
  const c0 = cards[0];
  assert.equal(c0.id, 0);
  assert.equal(c0.name, '950DT');
  assert.equal(c0.aiCorePct, 12);
  assert.equal(c0.hbmUsed, 44673 * MB);
  assert.equal(c0.hbmTotal, 98304 * MB);
  assert.equal(c0.memTotal, undefined);
});

test('container: non-zero device id is preserved, Warning health kept', () => {
  const cards = parseInfo(read('npu-smi-container.txt'));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 3);
  assert.equal(cards[0].health, 'Warning');
  assert.equal(cards[0].aiCorePct, 96);
  assert.equal(meanAiCore(cards), 96);
});

test('no device: empty result so the caller can degrade gracefully', () => {
  const cards = parseInfo(read('npu-smi-none.txt'));
  assert.equal(cards.length, 0);
});

test('regression: header row containing HBM-Usage never yields a card', () => {
  const headerOnly = [
    '| NPU     Name       | Health        | Power(W) Temp(C)',
    '| Chip    Bus-Id     | AICore(%) Memory-Usage(MB)  HBM-Usage(MB)',
  ].join('\n');
  assert.equal(parseInfo(headerOnly).length, 0);
});
