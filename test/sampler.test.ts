import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sampler, SamplerOptions } from '../src/core/sampler';
import { Snapshot } from '../src/core/types';
import { Codec, Sample, SampleSource } from '../src/core/sampleSource';

// The sampler is where the two cost decisions live: what a window refuses to read
// for itself, and what it lets another window read on its behalf. Both are pinned
// here through the SampleSource seam, which records the questions a tick asks.

class ScriptedSource implements SampleSource {
  /** Every key a tick went looking for, in order. */
  readonly asked: string[] = [];
  readonly published: string[] = [];
  private readonly queue = new Map<string, Array<Sample<unknown>>>();

  /** Hand these readings out for `key` instead of letting the tick collect them. */
  serve(key: string, ...samples: Array<Sample<unknown>>): void {
    this.queue.set(key, [...samples]);
  }

  async reuse<T>(key: string): Promise<Sample<T> | null> {
    const next = this.queue.get(key);
    return next && next.length ? (next.shift() as Sample<T>) : null;
  }

  async publish<T>(key: string, _value: T): Promise<number> {
    this.published.push(key);
    return Date.now();
  }

  async gather<T>(key: string, make: () => Promise<T>, _codec?: Codec<T>): Promise<Sample<T>> {
    this.asked.push(key);
    const hit = await this.reuse<T>(key);
    if (hit) {
      return hit;
    }
    const value = await make();
    return { value, ts: await this.publish(key, value) };
  }
}

const options = (patch: Partial<SamplerOptions> = {}): SamplerOptions => ({
  refreshIntervalSec: 2,
  historyPoints: 20,
  npuEnabled: false,
  npuCommand: 'npu-smi',
  gpuEnabled: false,
  gpuCommand: 'nvidia-smi',
  processTop: 8,
  scopeMode: 'host',
  processColumns: ['pid', 'name', 'cpu', 'mem'],
  accelColumns: [],
  shareSamples: true,
  ...patch,
});

const collect = (opts: SamplerOptions): { sampler: Sampler; snaps: Snapshot[] } => {
  const snaps: Snapshot[] = [];
  return { sampler: new Sampler(opts, (s) => snaps.push(s)), snaps };
};

const walked = (asked: string[]): number => asked.filter((k) => k.startsWith('proc:')).length;

test('a window nobody is looking at does not walk /proc', async () => {
  const source = new ScriptedSource();
  const { sampler, snaps } = collect(options({ source, processesWanted: () => false }));
  await sampler.refreshNow();
  await sampler.refreshNow();
  await sampler.refreshNow();
  sampler.stop();
  assert.equal(snaps.length, 3, 'the tick keeps its rhythm for the status bar');
  assert.ok(snaps.every((s) => s.processes.length === 0), 'the Top Processes card is not on screen');
  assert.equal(walked(source.asked), 0, `the walk was never asked for: ${source.asked.join(' ')}`);
  assert.ok(source.asked.includes('cpu:/proc/stat'), 'but the cheap host counters still come from here');
});

test('an open panel asks for the process sample, once per tick', async () => {
  const source = new ScriptedSource();
  const { sampler, snaps } = collect(options({ source, processesWanted: () => true }));
  await sampler.refreshNow();
  await sampler.refreshNow();
  sampler.stop();
  assert.equal(walked(source.asked), 2, 'both ticks wanted the list');
  // The first tick can only seed the baseline; the ranking needs a previous sample.
  assert.equal(snaps[0].processes.length, 0, 'a fresh baseline is not reported as a rate');
});

test('manual demand gets one walk, not a standing order', async () => {
  const source = new ScriptedSource();
  const { sampler } = collect(options({ source, processesWanted: () => false }));
  await sampler.refreshNow();
  assert.equal(walked(source.asked), 0, 'still nobody looking at it');
  await sampler.refreshWithProcesses();
  assert.equal(walked(source.asked), 1, 'the process dump command asked for one');
  await sampler.refreshNow();
  assert.equal(walked(source.asked), 1, 'and the next tick went back to skipping it');
  sampler.stop();
});

test('a borrowed reading is divided by its own timestamps', async () => {
  // The arithmetic consequence of sharing: if rates were still taken against this
  // window's wall clock, a sample that arrived 10 s ago would be reported as if it
  // described the last few milliseconds and the figure would be wildly wrong.
  const source = new ScriptedSource();
  const bytes = 1_000_000;
  source.serve('net:/proc/net/dev',
    { value: new Map([['eth0', { name: 'eth0', rxBytes: bytes, txBytes: 0 }]]), ts: 1_000_000 },
    { value: new Map([['eth0', { name: 'eth0', rxBytes: bytes + 10 * 1024, txBytes: 0 }]]), ts: 1_010_000 },
  );
  const { sampler, snaps } = collect(options({ source, processTop: 0 }));
  await sampler.refreshNow();
  await sampler.refreshNow();
  sampler.stop();
  const eth0 = snaps[1].net.interfaces.find((i) => i.name === 'eth0');
  assert.ok(eth0, 'the borrowed interface is on the snapshot');
  assert.equal(eth0.rxRate, (10 * 1024) / 10, '10 KiB over the 10 s between the two samples');
});

test('a borrowed sample is taken as it stands', async () => {
  // Sharing on means the tick accepts what the source hands it; the collector never
  // runs for that key, which is the whole point of the layer.
  const source = new ScriptedSource();
  const memory = { total: 8 * 1024 ** 3, used: 1, free: 2, cache: 3, buffers: 0, swapTotal: 0, swapUsed: 0 };
  source.serve('mem:/proc/meminfo', { value: memory, ts: Date.now() });
  const { sampler, snaps } = collect(options({ source, processTop: 0 }));
  await sampler.refreshNow();
  sampler.stop();
  assert.equal(snaps[0].memory.total, memory.total, 'the borrowed figure reached the snapshot');
  assert.ok(!source.published.includes('mem:/proc/meminfo'), 'and nothing was collected to overwrite it');
});
