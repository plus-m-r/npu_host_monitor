// One reading per machine, however many windows are open.
//
// Each VS Code window owns an extension host process, so N windows used to mean
// N copies of the same work: N `npu-smi` forks and N walks of /proc, all of them
// describing the same kernel counters. The obvious fix — one shared backend
// process that everyone connects to — is what an earlier version did, and it is
// what broke: a follower rendered whatever the owner decided to send, so its data
// flow depended on another process's event loop staying alive. Making that safe
// requires an election, a stale-socket rule, a liveness protocol and a timeout
// for each, i.e. a pile of tunables whose only job is to notice that a dependency
// exists.
//
// So this layer removes the dependency instead of adding a watchdog for it. No
// window waits for another one: every window owns its timer, its baselines, its
// history and its rendering, and what they share is a directory of stamped
// samples. Whoever needs a reading takes it if a fresh one exists and collects it
// otherwise. There is no owner, no role, nothing to hand over and nothing to time
// out — a missing, half-written, expired or foreign sample is simply a miss, and
// a miss costs one extra read.
//
// Freshness is not a guessed heartbeat: `maxAgeMs` is the caller's own sampling
// interval, so a borrowed sample is never older than the one this window would
// have produced itself.
//
// Shapes, top down:
//   SampleSource  the port; three methods, no filesystem in sight
//   DiskSampleSource the only adapter, and the only thing that touches a file
//   noSampleSource   the Null Object for "sharing off", so no caller branches
//   createSampleSource the one place that decides which of the two is used
//   mapCodec      the one serializer, for the two collectors that return a Map
//
// A sample carries the instant it was taken, and rates are computed from those
// instants rather than from this window's wall clock (see sampler.ts). That is
// what makes a borrowed reading arithmetically exact instead of approximate: the
// delta and the dt it is divided by come from the same two moments.
//
// Nothing here holds process-wide state: a source resolves its directory and its
// identity for itself and takes its clock as an argument, so the expiry rules are
// testable without sleeping and a test can own its own source.

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readText } from '../collectors/asyncfs';

/** Bumped whenever the published layout changes; an old file is then a miss. */
const SCHEMA = 2;

/** A reading plus the instant it was taken. */
export interface Sample<T> {
  value: T;
  ts: number;
}

/**
 * How one kind of sample crosses the gap between processes. Values reach disk as
 * JSON, which every collector's raw type already survives except the two that
 * hand back a Map — see {@link mapCodec}.
 */
export interface Codec<T> {
  toDisk(value: T): unknown;
  fromDisk(stored: unknown): T;
}

interface Published {
  schema: number;
  /** Which machine and which device view produced this sample. */
  identity: string;
  /** When the reading finished, wall clock ms. */
  ts: number;
  value: unknown;
}

/**
 * Port. A sampler says what it needs (`key`) and how to get it if nobody has it,
 * and never learns how the answer travelled.
 */
export interface SampleSource {
  /**
   * Somebody else's fresh sample for `key`, or null when we have to collect it.
   * A sample this same source published is never handed back: that would be our
   * own echo, and re-reading it every tick would freeze the panel.
   */
  reuse<T>(key: string, codec?: Codec<T>): Promise<Sample<T> | null>;
  /** Hand `value` to the other windows; resolves to the stamp it went out under. */
  publish<T>(key: string, value: T, codec?: Codec<T>): Promise<number>;
  /** Reuse, or run `make` and publish what it produced. */
  gather<T>(key: string, make: () => Promise<T>, codec?: Codec<T>): Promise<Sample<T>>;
}

/** Null Object: sharing off. Every question is a miss, so every tick collects. */
export const noSampleSource: SampleSource = {
  reuse: async () => null,
  publish: async () => 0,
  gather: async (_key, make) => ({ value: await make(), ts: Date.now() }),
};

/**
 * Factory. `maxAgeMs > 0` is the whole "is sharing on" question, decided here and
 * nowhere else, so no caller carries an off-sentinel.
 */
export function createSampleSource(maxAgeMs: number, now: () => number = () => Date.now()): SampleSource {
  return maxAgeMs > 0 ? new DiskSampleSource(maxAgeMs, now) : noSampleSource;
}

/**
 * Key convention: `<prefix>:<detail>`. The prefix survives into the file name so
 * a directory listing stays readable; the detail is hashed. Keep the number of
 * distinct keys small and stable — nothing here ever deletes a slot, so a key that
 * changes every tick (a pid-set hash, say) would litter the directory.
 */
export class DiskSampleSource implements SampleSource {
  private dirOnce?: Promise<string | null>;
  private identityOnce?: Promise<string>;
  /** Per key, the stamp our own last publish went out under. */
  private readonly mine = new Map<string, number>();

  constructor(
    private readonly maxAgeMs: number,
    /** Injectable clock, so staleness is testable without waiting for it. */
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Every rejection — unreadable, truncated by a crash, wrong schema, produced by
   * a different machine or container, our own echo, older than our interval —
   * takes the same branch, so a broken source can only ever cost one collection.
   */
  async reuse<T>(key: string, codec?: Codec<T>): Promise<Sample<T> | null> {
    const file = await this.slot(key);
    if (!file) {
      return null;
    }
    const published = await readPublished(file);
    if (!published || published.schema !== SCHEMA) {
      return null;
    }
    if (published.identity !== (await this.identity())) {
      return null;
    }
    if (published.ts <= (this.mine.get(key) ?? 0)) {
      return null;
    }
    if (this.now() - published.ts > this.maxAgeMs) {
      return null;
    }
    const value = codec ? codec.fromDisk(published.value) : (published.value as T);
    return value === undefined ? null : { value, ts: published.ts };
  }

  /**
   * Publish a reading. The stamp is taken here, once, and returned: the caller
   * uses it as the timestamp of the sample it is holding, so the arithmetic works
   * out identically whether or not the shared copy landed on disk.
   *
   * Atomic: write a private temp file, then rename it onto the slot, so a reader
   * sees the previous content or the new content and never a half file.
   *
   * Nothing deletes a slot. Names are fixed per key, each is overwritten on every
   * publish, and an expired one is a miss rather than a hazard — which is exactly
   * why no cleanup pass, lock or owner is needed here. A process killed between
   * the write and the rename can leave one small temp file behind in a per-user
   * temp directory the OS already reaps; paying a reaper for that would
   * reintroduce the machinery this file exists to avoid.
   */
  async publish<T>(key: string, value: T, codec?: Codec<T>): Promise<number> {
    const ts = this.now();
    this.mine.set(key, ts);
    const file = await this.slot(key);
    if (!file) {
      return ts;
    }
    const payload: Published = {
      schema: SCHEMA,
      identity: await this.identity(),
      ts,
      value: codec ? codec.toDisk(value) : value,
    };
    // The nonce is what keeps the swap atomic inside this process as well: `stop()`
    // clears a timer but not a tick already in flight, so a rebuilt sampler can be
    // publishing a key while the sampler it replaced is still publishing it. Two
    // writers on one temp name means the loser keeps writing into the inode the
    // winner already renamed onto the slot — a slot rewritten in place, which is the
    // one thing the rename exists to prevent.
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    } catch {
      // Sharing is an optimisation: a read-only or full scratch dir means this
      // window keeps collecting for itself, which is the pre-sharing behaviour.
      try {
        await fs.promises.rm(tmp, { force: true });
      } catch {
        /* nothing left to do */
      }
    }
    return ts;
  }

  async gather<T>(key: string, make: () => Promise<T>, codec?: Codec<T>): Promise<Sample<T>> {
    const hit = await this.reuse<T>(key, codec);
    if (hit) {
      return hit;
    }
    const value = await make();
    return { value, ts: await this.publish(key, value, codec) };
  }

  /**
   * Where the answer to `key` lives, or null when this filesystem cannot hold a
   * shared file at all. Public because the interesting tests seed a foreign or
   * damaged sample directly rather than through a publish.
   */
  async slot(key: string): Promise<string | null> {
    const base = await this.dir();
    if (!base) {
      return null;
    }
    const digest = createHash('sha1').update(key).digest('hex').slice(0, 10);
    const prefix = key.slice(0, key.indexOf(':')).replace(/[^a-z0-9.-]/gi, '') || 'sample';
    return path.join(base, `${prefix}-${digest}.json`);
  }

  /**
   * Resolved once per source: an unwritable /tmp is not going to change while we
   * run, and retrying would be the liveness protocol this design removed.
   */
  private dir(): Promise<string | null> {
    if (!this.dirOnce) {
      this.dirOnce = makeDir();
    }
    return this.dirOnce;
  }

  private identity(): Promise<string> {
    if (!this.identityOnce) {
      this.identityOnce = readIdentity();
    }
    return this.identityOnce;
  }
}

/** The two collectors whose raw type is a Map, which JSON turns into `{}`. */
export function mapCodec<V>(): Codec<Map<string, V>> {
  return {
    toDisk: (map) => [...map.entries()],
    fromDisk: (stored) => new Map(Array.isArray(stored) ? (stored as [string, V][]) : []),
  };
}

/** Per-user scratch directory, or null when none of the candidates is usable. */
async function makeDir(): Promise<string | null> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'shared';
  for (const base of [process.env.XDG_RUNTIME_DIR, os.tmpdir()]) {
    if (!base) {
      continue;
    }
    const dir = path.join(base, `npu-monitor-${uid}`);
    try {
      // 0700: the readings are nobody else's business, and a private dir is what
      // keeps other users out even on a shared /tmp. Note that mkdir does not apply
      // its mode to a directory that already exists, so the mode is asserted
      // separately: failing to set it means somebody else owns this one, which is a
      // reason to stop sharing rather than to publish into their directory.
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.promises.chmod(dir, 0o700);
      return dir;
    } catch {
      // XDG_RUNTIME_DIR may be unset-but-advertised, or /tmp read-only: fall
      // through to the next candidate, then to "no sharing".
    }
  }
  return null;
}

/**
 * What makes two windows' readings interchangeable: the same boot of the same
 * machine, and the same view of the resources.
 *
 * The hostname is needed because $TMPDIR is routinely a shared network mount on
 * compute clusters — without it, eight front-end nodes would happily publish one
 * file and read each other's GPUs and memory counters. The boot id also retires a
 * reading across a reboot.
 *
 * `/proc/self/cgroup` is used as an opaque token, never parsed: a container that
 * sees two of eight cards must not borrow the host's table, and its cgroup path is
 * what differs. A user who moves between cgroups mid-session just re-reads.
 */
async function readIdentity(): Promise<string> {
  const boot = (await readText('/proc/sys/kernel/random/boot_id'))?.trim() ?? '';
  const cgroup = (await readText('/proc/self/cgroup'))?.trim() ?? '';
  return `${os.hostname()}|${boot}|${cgroup}`;
}

/** A file we cannot make sense of is not an error, it is a miss. */
async function readPublished(file: string): Promise<Published | null> {
  const raw = await readText(file);
  if (!raw) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  const p = parsed as Partial<Published>;
  if (typeof p.ts !== 'number' || typeof p.identity !== 'string' || p.value === undefined) {
    return null;
  }
  return p as Published;
}
