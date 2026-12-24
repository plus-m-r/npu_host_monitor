import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSampleSource,
  DiskSampleSource,
  mapCodec,
  noSampleSource,
} from '../src/core/sampleSource';

// The sharing layer is a directory of stamped samples, so these tests are mostly
// about misses: every way a sample can be unusable must read as "collect it
// yourself", never as an error and never as somebody else's numbers.
//
// One trap runs through all of them: a source never hands back what *it* published,
// so a test that published and then read on the same instance learns nothing. Every
// "was it reusable" assertion therefore reads through a second instance, which is
// what another window over the same directory actually is.

const uniq = (tag: string): string => `${tag}:${process.pid}:${Math.random()}`;

/**
 * A source plus the clock it was built with. Time is injected rather than slept
 * through, so the freshness rule can be stated exactly and tested in microseconds.
 */
function windowed(maxAgeMs: number, start = 1_700_000_000_000) {
  let now = start;
  return {
    source: new DiskSampleSource(maxAgeMs, () => now),
    /** Somebody else's window, at the same instant. */
    peer: (ageMs = maxAgeMs) => new DiskSampleSource(ageMs, () => now),
    advance: (ms: number) => { now += ms; },
    get at(): number { return now; },
  };
}

/** The slot a key lands in, from a source that is only there to name it. */
const probe = new DiskSampleSource(60_000);

async function rewrite(key: string, patch: (p: Record<string, unknown>) => void): Promise<void> {
  const file = await probe.slot(key);
  assert.ok(file, 'the scratch directory must be usable here');
  const payload = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Record<string, unknown>;
  patch(payload);
  await fs.promises.writeFile(file, JSON.stringify(payload));
}

test('a published sample is reused, and an absent one is not', async () => {
  const key = uniq('reuse');
  const w = windowed(60_000);
  assert.equal(await w.peer().reuse<string>(key), null, 'nothing published yet');
  const ts = await w.source.publish(key, 'npu-smi table\n');
  assert.deepEqual(await w.peer().reuse<string>(key), { value: 'npu-smi table\n', ts });
});

test('a source never hands its own publish back as an answer', async () => {
  // Otherwise a lone window would re-read what it wrote one tick ago forever, and
  // the panel would freeze instead of refreshing.
  const key = uniq('echo');
  const w = windowed(60_000);
  const ts = await w.source.publish(key, 'mine\n');
  assert.equal(ts, 1_700_000_000_000, 'the stamp is the injected clock');
  assert.equal(await w.source.reuse<string>(key), null, 'that stamp is ours, not a peer answer');
  assert.deepEqual(await w.peer().reuse<string>(key), { value: 'mine\n', ts });
});

test('sharing off is the Null Object, not a sentinel every caller tests', async () => {
  const key = uniq('off');
  const w = windowed(60_000);
  await w.source.publish(key, 'fresh\n');
  assert.equal(createSampleSource(0), noSampleSource, 'the factory hands out the null source');
  assert.equal(createSampleSource(-1), noSampleSource);
  assert.ok(createSampleSource(5_000) instanceof DiskSampleSource, 'a positive age builds the adapter');
  assert.equal(await noSampleSource.reuse<string>(key), null, 'it never answers');
  assert.equal(await noSampleSource.publish(key, 'x'), 0, 'and it never claims a stamp');
  let runs = 0;
  const got = await noSampleSource.gather(key, async () => { runs += 1; return 7; });
  assert.equal(runs, 1, 'gather does the work itself');
  assert.equal(got.value, 7);
  assert.ok(got.ts > 0, 'and stamps it with the real clock');
});

test('a sample older than the reader interval is not an answer', async () => {
  // Same wall clock in both cases: freshness is the reader's policy, not a
  // property of the file, which is why it cannot be a guessed global timeout.
  const key = uniq('stale');
  const writer = windowed(60_000);
  await writer.source.publish(key, 'old\n');
  const quick = writer.peer(2_000);
  const slow = writer.peer(20_000);
  writer.advance(10_000);
  assert.equal(await quick.reuse<string>(key), null, '10 s old against a 2 s interval');
  assert.equal((await slow.reuse<string>(key))?.value, 'old\n', 'a slower window may still use it');
});

test('a sample from another machine or another container is a miss', async () => {
  const key = uniq('foreign');
  const w = windowed(60_000);
  await w.source.publish(key, 'not ours\n');
  // $TMPDIR is a shared mount on plenty of clusters: the file alone proves
  // nothing, the identity inside it does.
  for (const identity of ['other-host|boot|/', 'this-host|boot|/docker/somebody-else']) {
    await rewrite(key, (p) => {
      p.identity = identity;
    });
    assert.equal(await w.peer().reuse<string>(key), null, `${identity} is not our view of the machine`);
  }
});

test('a damaged or unexpected file is a miss instead of a crash', async () => {
  const key = uniq('damaged');
  const w = windowed(60_000);
  await w.source.publish(key, 'fine\n');
  assert.equal((await w.peer().reuse<string>(key))?.value, 'fine\n', 'the healthy file reads first');
  const file = await probe.slot(key);
  assert.ok(file);
  for (const body of ['', '{', 'not json at all', '[]', 'null', '{"schema":1}', '{"schema":2,"identity":"a","ts":1}']) {
    await fs.promises.writeFile(file, body);
    assert.equal(await w.peer().reuse<string>(key), null, `body ${JSON.stringify(body)}`);
  }
  await rewrite(key, (p) => {
    p.schema = 99;
  });
  assert.equal(await w.peer().reuse<string>(key), null, 'an unknown layout is not ours to interpret');
});

test('a Map survives the trip through disk', async () => {
  // Two collectors hand back a Map, which JSON would flatten to {}.
  const key = uniq('net');
  const codec = mapCodec<{ rx: number }>();
  const w = windowed(60_000);
  await w.source.publish(key, new Map([['eth0', { rx: 11 }], ['eth1', { rx: 22 }]]), codec);
  const hit = await w.peer().reuse(key, codec);
  assert.ok(hit, 'the round trip came back');
  assert.ok(hit.value instanceof Map, 'decoded back into a Map');
  assert.equal(hit.value.get('eth1')?.rx, 22);
  assert.equal(hit.ts, w.at);
});

test('gather reuses when it can and collects when it cannot', async () => {
  const key = uniq('gather');
  let runs = 0;
  const make = async () => { runs += 1; return `sample ${runs}`; };
  const w = windowed(60_000);
  assert.equal((await w.source.gather(key, make)).value, 'sample 1');
  w.advance(2_000);
  assert.equal((await w.source.gather(key, make)).value, 'sample 2', 'its own echo is not an answer');
  assert.equal(runs, 2, 'so a lone window collects on every tick, as it would without sharing');
  // A peer that has not collected anything takes the newest published sample as is.
  const peer = w.peer();
  assert.equal((await peer.gather(key, make)).value, 'sample 2');
  assert.equal(runs, 2, 'and did not collect at all');
  assert.equal((await peer.gather(key, make)).value, 'sample 2', 'still ours to reuse, not its own');
  assert.equal(runs, 2, 'the peer keeps reusing while the sample stays fresh');
});

test('two different keys never read each other, and the file says which is which', async () => {
  const a = `cli-npu:${Math.random()}`;
  const b = `cli-gpu:${Math.random()}`;
  const w = windowed(60_000);
  await w.source.publish(a, 'A\n');
  await w.source.publish(b, 'B\n');
  const fileA = await probe.slot(a);
  const fileB = await probe.slot(b);
  assert.ok(fileA && fileB && fileA !== fileB);
  assert.match(path.basename(fileA), /^cli-npu-[0-9a-f]{10}\.json$/, 'readable prefix, hashed detail');
  const reader = w.peer();
  assert.equal((await reader.reuse<string>(a))?.value, 'A\n');
  assert.equal((await reader.reuse<string>(b))?.value, 'B\n');
});

test('publishing leaves exactly one file, rewritten in place', async () => {
  const key = uniq('atomic');
  const file = await probe.slot(key);
  assert.ok(file);
  const w = windowed(60_000);
  await w.source.publish(key, 'A\n');
  w.advance(1);
  await w.source.publish(key, 'B\n');
  const stem = path.basename(file).replace(/\.json$/, '');
  const mine = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(stem));
  assert.deepEqual(mine, [`${stem}.json`], 'the rename clears the temp file; no slot litter');
  assert.equal((await w.peer().reuse<string>(key))?.value, 'B\n');
});

test('a scratch directory that already exists is made private before use', async () => {
  // mkdir leaves the mode of an existing directory alone, so a 0755 leftover (an
  // earlier run, a shared /tmp, somebody else's guess at the name) would otherwise
  // be the directory our readings live in.
  const slot = await probe.slot(uniq('dir-mode'));
  assert.ok(slot, 'the scratch directory must be usable here');
  const dir = path.dirname(slot);
  await fs.promises.chmod(dir, 0o755);
  await windowed(60_000).source.publish(uniq('dir-mode'), 'A\n');
  assert.equal(fs.statSync(dir).mode & 0o077, 0, 'the source claims the directory, not just the files');
});

test('the shared samples are private to the user', async () => {
  const key = uniq('perms');
  const w = windowed(60_000);
  await w.source.publish(key, 'A\n');
  const file = await probe.slot(key);
  assert.ok(file);
  const dirMode = fs.statSync(path.dirname(file)).mode;
  const fileMode = fs.statSync(file).mode;
  assert.equal(dirMode & 0o077, 0, 'no group/other access on the directory');
  assert.equal(fileMode & 0o077, 0, 'no group/other access on the file');
});
