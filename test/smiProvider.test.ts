import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { AscendProvider } from '../src/accelerators/npuProvider';
import { RunResult } from '../src/accelerators/smiProvider';
import { Sample, SampleSource } from '../src/core/sampleSource';

// The provider depends on the SampleSource port and nothing else, so the whole
// cross-window behaviour can be exercised here: no filesystem, no fork. This is
// where the two failure modes that broke the old design are pinned: borrowing a
// peer's table, and never borrowing one's own.

const FIX = path.join(__dirname, '..', '..', 'test', 'fixtures');
const TABLE = fs.readFileSync(path.join(FIX, 'npu-smi-910b.txt'), 'utf8');

/**
 * The disk adapter's rules, without the disk. `slots` is what two windows share
 * (the directory); a source instance is what one window owns, including its
 * memory of which samples it published itself.
 */
class MemorySource implements SampleSource {
  readonly published: Array<[string, unknown]> = [];
  private readonly mine = new Map<string, number>();

  constructor(
    private readonly slots: Map<string, { value: unknown; ts: number }>,
    private readonly clock: { at: number },
  ) {}

  async reuse<T>(key: string): Promise<Sample<T> | null> {
    const hit = this.slots.get(key);
    if (!hit || hit.ts <= (this.mine.get(key) ?? 0)) {
      return null;
    }
    return { value: hit.value as T, ts: hit.ts };
  }

  async publish<T>(key: string, value: T): Promise<number> {
    const ts = ++this.clock.at;
    this.mine.set(key, ts);
    this.slots.set(key, { value, ts });
    this.published.push([key, value]);
    return ts;
  }

  async gather<T>(key: string, make: () => Promise<T>): Promise<Sample<T>> {
    const hit = await this.reuse<T>(key);
    if (hit) {
      return hit;
    }
    const value = await make();
    return { value, ts: await this.publish(key, value) };
  }
}

/** One machine: the shared slots plus the wall clock every window reads. */
const machine = () => ({ slots: new Map<string, { value: unknown; ts: number }>(), clock: { at: 0 } });

/** The template method with the spawn replaced, so forks are countable. */
class FakeSmi extends AscendProvider {
  forks = 0;

  constructor(source: SampleSource, private readonly stdout: string = TABLE) {
    super({ command: 'npu-smi', timeoutMs: 1000, source });
  }

  protected exec(): Promise<RunResult> {
    this.forks += 1;
    return Promise.resolve({ ok: true, stdout: this.stdout, stderr: '' });
  }
}

test('a borrowed table renders exactly as our own fork would', async () => {
  const host = machine();
  // What a peer published is addressed by the command line, as the provider builds it.
  const peer = new MemorySource(host.slots, host.clock);
  await peer.publish('cli-npu:npu-smi\u0000info', TABLE);
  const ours = new FakeSmi(new MemorySource(host.slots, host.clock));
  const status = await ours.collect();
  assert.equal(ours.forks, 0, 'the peer answered it, so nothing was spawned here');
  assert.equal(status.available, true);
  assert.equal(status.cards.length, 2);
  assert.equal(status.cards[0].name, '910B2');
});

test('a lone window forks every tick and never recycles its own answer', async () => {
  // The card-freeze regression: reusing our own previous output would look like a
  // hit and leave the panel showing one table forever.
  const host = machine();
  const source = new MemorySource(host.slots, host.clock);
  const alone = new FakeSmi(source);
  for (let tick = 0; tick < 3; tick++) {
    const status = await alone.collect();
    assert.equal(status.available, true, `tick ${tick}`);
    assert.equal(alone.forks, tick + 1, 'still asking the tool');
  }
  assert.equal(source.published.length, 3, 'and still handing each one to the peers');
  assert.equal(source.published[0][1], TABLE, 'under the key a peer will find it by');
});

test('the second window saves its fork on the very first tick', async () => {
  const host = machine();
  const first = new FakeSmi(new MemorySource(host.slots, host.clock));
  const second = new FakeSmi(new MemorySource(host.slots, host.clock));
  await first.collect();
  await second.collect();
  assert.equal(first.forks, 1);
  assert.equal(second.forks, 0, 'one reading per machine, per interval');
});

test('an unusable table is not handed to the other windows', async () => {
  const host = machine();
  const source = new MemorySource(host.slots, host.clock);
  const broken = new FakeSmi(source, '\n');
  const status = await broken.collect();
  assert.equal(status.available, false, 'the card degrades here');
  assert.deepEqual(source.published, [], 'a half-broken tool cannot spread its breakage');
});

test('without a source every tick is its own query', async () => {
  const alone = new FakeSmi({
    reuse: async () => null,
    publish: async () => 0,
    gather: async (_key, make) => ({ value: await make(), ts: 0 }),
  });
  await alone.collect();
  await alone.collect();
  assert.equal(alone.forks, 2, 'sharing off is the pre-sharing behaviour, not a bug');
});
