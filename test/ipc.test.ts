import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LineFramer, encode } from '../src/ipc/protocol';
import { MonitorRole, MonitorService } from '../src/ipc/service';
import { SamplerOptions } from '../src/core/sampler';
import { HistoryPoint, Snapshot } from '../src/core/types';

test('LineFramer: splits NDJSON, tolerates partial and malformed lines', () => {
  const got: Array<{ n: number }> = [];
  const f = new LineFramer<{ n: number }>((m) => got.push(m));
  f.feed(Buffer.from('{"n":1}\n{"n":'));
  f.feed(Buffer.from('2}\ngarbage\n{"n":3}\n'));
  assert.deepEqual(got.map((x) => x.n), [1, 2, 3]);
});

test('encode: produces a single newline-terminated frame', () => {
  const line = encode({ type: 'refresh' });
  assert.ok(line.endsWith('\n'));
  assert.equal(line.split('\n').length, 2); // content + trailing empty
});

// Integration: two services on one socket elect a single backend, the follower
// receives the shared snapshot, and re-elects when the backend goes away.
const opts: SamplerOptions = {
  refreshIntervalSec: 0.5,
  historyPoints: 10,
  npuEnabled: false,
  npuCommand: 'npu-smi',
  gpuEnabled: false,
  gpuCommand: 'nvidia-smi',
  processTop: 0,
  scopeMode: 'host',
  processColumns: ['pid', 'name', 'cpu', 'mem'],
  accelColumns: [],
};

function tmpSocket(tag: string): string {
  return path.join(os.tmpdir(), `npu-test-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.sock`);
}

async function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('election: one owner, one follower fed by the shared backend, failover on close', async () => {
  const sock = tmpSocket('handoff');
  let ownerRole: MonitorRole | undefined;
  let followerRole: MonitorRole | undefined;
  let ownerSnap: Snapshot | undefined;
  let followerSnap: Snapshot | undefined;
  let followerHist: HistoryPoint[] = [];

  const owner = new MonitorService(sock, opts, {
    onUpdate: (s) => { ownerSnap = s; },
    onRole: (r) => { ownerRole = r; },
  });
  owner.start();
  await waitFor(() => ownerRole === 'owner' && !!ownerSnap);

  const follower = new MonitorService(sock, opts, {
    onUpdate: (s, h) => { followerSnap = s; followerHist = h; },
    onRole: (r) => { followerRole = r; },
  });
  follower.start();
  await waitFor(() => followerRole === 'follower' && !!followerSnap);

  assert.ok(ownerSnap && followerSnap);
  assert.ok(Number.isFinite(followerSnap!.cpu.usage));
  assert.ok(followerHist.length >= 0);
  // Same backend clock: the follower lags the owner by at most a tick or two.
  assert.ok(followerSnap!.ts > 0 && followerSnap!.ts <= ownerSnap!.ts + 1);
  assert.ok(ownerSnap!.ts - followerSnap!.ts < 3000);

  // Backend goes away -> follower re-elects itself as the new owner.
  owner.dispose();
  await waitFor(() => followerRole === 'owner');

  follower.dispose();
  try { fs.unlinkSync(sock); } catch { /* already gone */ }
});
