import { Snapshot, HistoryPoint, ProcSample } from './types';
import { Ring } from './ring';
import { CpuRaw, cpuUsagePct, indexById, readCpuRaw } from '../collectors/cpu';
import { readMemory } from '../collectors/memory';
import { computeNet, NetRawEntry, readNetRaw } from '../collectors/net';
import { computeDisk, DiskRawEntry, readDiskRaw } from '../collectors/disk';
import { enrichProcesses, indexProcesses, readProcRaw, readUptimeSec, topProcesses, UserNames } from '../collectors/process';
import { procSources } from '../columns';
import {
  CGroupInfo,
  cgroupCpuPct,
  cgroupIoRates,
  cgroupThrottlePct,
  containerMemory,
  emptyCGroup,
  initContainer,
  readCGroup,
  resolveScope,
} from '../collectors/cgroup';
import { AcceleratorProvider, AcceleratorStatus, hasDevices, meanMem, meanUtil } from '../accelerators/types';
import { createSampleSource, mapCodec, Sample, SampleSource } from './sampleSource';
import { AscendProvider } from '../accelerators/npuProvider';
import { NvidiaProvider } from '../accelerators/gpuProvider';

export interface SamplerOptions {
  refreshIntervalSec: number;
  historyPoints: number;
  npuEnabled: boolean;
  npuCommand: string;
  gpuEnabled: boolean;
  gpuCommand: string;
  /** Rows kept per ranking for the process list; 0 skips /proc/<pid> reads. */
  processTop: number;
  /** Whose resources to report: the container budget or the whole host. */
  scopeMode: 'auto' | 'host' | 'container';
  /** Enabled top-process column ids: gates the extra per-pid file reads. */
  processColumns: string[];
  /** Enabled accelerator column ids: nvidia-smi queries only these fields. */
  accelColumns: string[];
  /**
   * Reuse another window's raw readings for this machine instead of collecting a
   * second copy: the /proc counters and the accelerator CLI output. Rates stay
   * this window's own — only the underlying cumulative counters are shared, and a
   * window that finds nothing fresh reads them itself, so no window can be
   * starved by another.
   */
  shareSamples: boolean;
  /**
   * Whether the process list is being looked at right now, so a window with a
   * closed panel can skip the walk. Omitted means "always wanted".
   */
  processesWanted?: () => boolean;
  /**
   * Where shared readings come from. Injected so a test can watch which samples a
   * tick asks for; the default is built from {@link shareSamples}.
   */
  source?: SampleSource;
}

/** The one rule for "how old may a borrowed reading be": never older than a tick. */
function sampleIntervalMs(opts: SamplerOptions): number {
  return Math.max(1000, opts.refreshIntervalSec * 1000);
}

/** Seconds covered by two samples of the same kind; 0 until we hold a pair. */
function elapsed(prev: Sample<unknown> | null, cur: number): number {
  return prev ? Math.max(0.001, (cur - prev.ts) / 1000) : 0;
}

/**
 * Facade over all collectors. Reads /proc and /sys asynchronously; accelerators
 * (NPU/GPU) are the {@link AcceleratorProvider} strategies plugged in here. Two
 * things keep the cost of N windows near the cost of one: the {@link SampleSource}
 * shared with them, which hands over another window's reading when there is a
 * fresh one, and the demand gate on the process walk. Every rate is computed from
 * the timestamps of the two samples it divides, so a borrowed reading is as exact
 * as one we took ourselves. The first tick seeds cumulative counters, so rates
 * are meaningful from the second tick.
 */
export class Sampler {
  private timer?: NodeJS.Timeout;
  /**
   * Previous sample per source, together with the instant it was taken: a delta
   * is only meaningful against the dt between those two instants.
   */
  private prevCpu: Sample<CpuRaw> | null = null;
  private prevNet: Sample<Map<string, NetRawEntry>> | null = null;
  private prevDisk: Sample<Map<string, DiskRawEntry>> | null = null;
  private prevProcs: Sample<Map<number, ProcSample>> | null = null;
  private prevCgroup: Sample<CGroupInfo> | null = null;
  private readonly procUsers = new UserNames();
  private prevTs = 0;
  private running = false;
  private forceProcs = false;

  private readonly providers: AcceleratorProvider[] = [];
  private readonly lastAccel = new Map<string, AcceleratorStatus>();
  private lastAccelAt = 0;
  private readonly source: SampleSource;

  readonly history: Ring;

  constructor(private opts: SamplerOptions, private onUpdate: (s: Snapshot) => void) {
    this.history = new Ring(opts.historyPoints);
    const timeoutMs = Math.max(1500, opts.refreshIntervalSec * 1000);
    // One source for the whole window: the collectors and the providers ask
    // different questions (the key holds the difference) but the age a borrowed
    // reading may have is this sampler's own rhythm, so it is stated once here.
    this.source = opts.source ?? createSampleSource(opts.shareSamples ? sampleIntervalMs(opts) : 0);
    if (opts.npuEnabled) {
      this.providers.push(new AscendProvider({ command: opts.npuCommand, timeoutMs, source: this.source }));
    }
    if (opts.gpuEnabled) {
      this.providers.push(new NvidiaProvider({ command: opts.gpuCommand, timeoutMs, columns: opts.accelColumns, source: this.source }));
    }
  }

  start(): void {
    this.stop();
    const ms = Math.max(500, this.opts.refreshIntervalSec * 1000);
    this.tick().catch(() => undefined);
    this.timer = setInterval(() => { this.tick().catch(() => undefined); }, ms);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async refreshNow(): Promise<void> {
    await this.tick();
  }

  /** One tick that definitely walks /proc/<pid>, for the manual process dump. */
  async refreshWithProcesses(): Promise<void> {
    this.forceProcs = true;
    await this.tick();
  }

  /**
   * The process list has exactly two consumers: the open panel's Top Processes
   * card and the opt-in per-tick log. History points carry no per-process field,
   * so a window whose panel is closed reads the walk for nobody — and that walk
   * is the most expensive read of a tick (it scales with the process count).
   */
  private wantsProcesses(): boolean {
    if (this.opts.processTop <= 0) {
      return false;
    }
    if (this.forceProcs) {
      return true;
    }
    return this.opts.processesWanted ? this.opts.processesWanted() : true;
  }

  private async tick(): Promise<void> {
    if (this.running) {
      return; // overlap guard when a CLI is slow
    }
    this.running = true;
    try {
      const now = Date.now();
      const dt = this.prevTs > 0 ? Math.max(0.001, (now - this.prevTs) / 1000) : 0;

      // The base procfs reads are independent files: fire them together so a tick
      // waits on the slowest, not on their sum, and none of them blocks the host.
      // Each goes through the shared source, so on a machine with several open
      // windows the kernel counters are read about once per interval in total.
      const [cpuSample, memSample, netSample, diskSample, containerHint] = await Promise.all([
        this.source.gather('cpu:/proc/stat', readCpuRaw),
        this.source.gather('mem:/proc/meminfo', readMemory),
        this.source.gather('net:/proc/net/dev', readNetRaw, mapCodec<NetRawEntry>()),
        this.source.gather('disk:/proc/diskstats', readDiskRaw, mapCodec<DiskRawEntry>()),
        initContainer(),
      ]);
      const mem = memSample.value;
      mem.origin = 'meminfo';

      // Whose resources are we allowed to report? Read-only cgroup files, all of
      // them best effort: a container may hide or remap any of this, which must
      // degrade to host-wide numbers rather than to an error.
      const cgSample = this.opts.scopeMode === 'host'
        ? { value: emptyCGroup(), ts: now }
        : await this.source.gather<CGroupInfo>('cgroup', () => readCGroup());
      const cg = cgSample.value;
      const hostCores = cpuSample.value.cores.length;
      const scope = resolveScope(cg, hostCores, mem.total, {
        mode: this.opts.scopeMode,
        containerHint,
      });

      // Only touch /proc/<pid> when someone actually wants the list; this is the
      // most expensive part of a tick. A confined cgroup additionally narrows
      // the walk to its own pids, which is both honest and far cheaper than
      // scanning the host.
      const wantProcs = this.wantsProcesses();
      this.forceProcs = false;
      // Keyed by the scope rather than by the pid set: a peer's rows from a
      // hundred milliseconds ago describe the same processes, and a pid that is
      // new to us simply has no previous sample, so it is skipped by the ranking.
      const procSample = wantProcs
        ? await this.source.gather(`proc:${cg.path || 'host'}`, async () =>
            readProcRaw(scope.confined && cg.procs ? new Set(cg.procs) : null))
        : null;
      const procRaw = procSample ? procSample.value : [];

      // Refresh accelerators at most once per tick, never concurrently.
      if (this.providers.length && now - this.lastAccelAt >= sampleIntervalMs(this.opts)) {
        await this.sampleAccelerators();
        this.lastAccelAt = now;
      }

      // Per-source intervals: a borrowed reading is stamped when it was taken, and
      // dividing its delta by anything else would be a different number.
      const dtCpu = elapsed(this.prevCpu, cpuSample.ts);
      const dtNet = elapsed(this.prevNet, netSample.ts);
      const dtDisk = elapsed(this.prevDisk, diskSample.ts);
      const dtCgroup = elapsed(this.prevCgroup, cgSample.ts);
      const dtProcs = procSample ? elapsed(this.prevProcs, procSample.ts) : 0;

      // Host-wide CPU figures are always computed: they are the fallback when a
      // cgroup has no readable counter, and the reference line a container view
      // needs to show so nobody mistakes the two for each other.
      const cpuRaw = cpuSample.value;
      let hostUsage = 0;
      const hostPerCore: number[] = [];
      if (this.prevCpu && dtCpu > 0) {
        if (cpuRaw.aggregate && this.prevCpu.value.aggregate) {
          hostUsage = cpuUsagePct(this.prevCpu.value.aggregate, cpuRaw.aggregate);
        }
        const prevCores = indexById(this.prevCpu.value.cores);
        for (const c of cpuRaw.cores) {
          const p = prevCores.get(c.id);
          hostPerCore.push(p ? cpuUsagePct(p, c) : 0);
        }
      } else {
        hostPerCore.length = cpuRaw.cores.length;
      }

      let usage = hostUsage;
      let perCore = hostPerCore;
      let perCoreIds: number[] | undefined;
      let cgroupScoped = false;
      if (scope.confined) {
        // /proc/stat aggregates every core of the machine, so a container must
        // use its own cumulative CPU time instead: 100% = the whole quota burnt.
        const cgPct = cgroupCpuPct(this.prevCgroup?.value.cpuUsageUsec ?? null, cg.cpuUsageUsec, dtCgroup, scope.cores);
        if (cgPct !== null) {
          usage = cgPct;
          cgroupScoped = true;
        }
        if (scope.cpuSet) {
          // A cpuset names real cores, so the per-core strip stays meaningful.
          perCoreIds = scope.cpuSet;
          perCore = scope.cpuSet.map((i) => hostPerCore[i] ?? 0);
        } else {
          // A quota says nothing about *which* cores ran: no strip.
          perCore = [];
        }
      }

      const net = await computeNet(this.prevNet?.value ?? null, netSample.value, dtNet);
      const diskDevices = computeDisk(this.prevDisk?.value ?? null, diskSample.value, dtDisk);
      const physical = net.filter((n) => n.physical);
      const cgroupMemory = containerMemory(cg, scope);
      const memory = cgroupMemory ?? mem;
      if (cgroupMemory) {
        cgroupMemory.origin = 'cgroup';
      }

      // Disk I/O charged to this cgroup only. A container whose cgroup has no io
      // accounting (the io controllers simply are not delegated in many images
      // and slices) shows nothing at all: /proc/diskstats describes the whole
      // machine, and labelling that as ours would be a different lie.
      let readRate: number | null = diskDevices.reduce((a, d) => a + d.readRate, 0);
      let writeRate: number | null = diskDevices.reduce((a, d) => a + d.writeRate, 0);
      let devices = diskDevices;
      if (scope.confined) {
        const io = cgroupIoRates(this.prevCgroup?.value ?? null, cg, dtCgroup);
        readRate = io ? io.read : null;
        writeRate = io ? io.written : null;
        devices = []; // io.stat gives one aggregate per device class, not diskstats names
      }

      let processes: ProcSample[] = [];
      if (wantProcs && dtProcs > 0 && this.prevProcs) {
        processes = topProcesses(this.prevProcs.value, procRaw, { limit: this.opts.processTop, memTotal: memory.total, dt: dtProcs });
        // "灵活采集": only pay for the columns that are visible. Ranking came
        // from the already-read stat; the survivor-only files (status/io/cmdline)
        // and boot time are read here, and only when an enabled column needs them.
        if (processes.length) {
          const sources = procSources(this.opts.processColumns);
          const needAge = this.opts.processColumns.includes('etime');
          if (sources.has('status')) {
            await this.procUsers.load();
          }
          const uptimeSec = needAge ? await readUptimeSec() : null;
          await enrichProcesses(processes, { sources, uptimeSec, needAge, users: this.procUsers });
        }
      }

      if (scope.confined) {
        scope.throttlePct = cgroupThrottlePct(
          this.prevCgroup?.value.cpuThrottledUsec ?? null,
          cg.cpuThrottledUsec,
          dtCgroup,
        );
        scope.host = { cpuUsage: hostUsage, memUsed: mem.used, memTotal: mem.total };
      }

      const snap: Snapshot = {
        ts: now,
        cpu: {
          cores: scope.confined ? scope.cores : hostCores,
          usage,
          perCore,
          perCoreIds,
          load: cpuRaw.load,
          hostCores,
          cgroupScoped,
        },
        memory,
        net: {
          rxRate: physical.reduce((a, n) => a + n.rxRate, 0),
          txRate: physical.reduce((a, n) => a + n.txRate, 0),
          interfaces: net,
        },
        disk: { readRate, writeRate, devices },
        accelerators: this.providers.map((p) => this.lastAccel.get(p.kind) ?? { kind: p.kind, label: p.label, available: false, reason: 'not sampled yet', cards: [] }),
        processes,
        scope,
      };

      this.prevCpu = cpuSample;
      this.prevNet = netSample;
      this.prevDisk = diskSample;
      this.prevCgroup = this.opts.scopeMode === 'host' ? null : cgSample;
      // A skipped walk clears the baseline, so the first tick that walks again only
      // seeds counters instead of reporting a rate over an arbitrary gap.
      this.prevProcs = wantProcs && procSample ? { value: indexProcesses(procSample.value), ts: procSample.ts } : null;
      this.prevTs = now;

      if (dt > 0) {
        this.history.push(this.toPoint(snap));
      }
      this.onUpdate(snap);
    } finally {
      this.running = false;
    }
  }

  private async sampleAccelerators(): Promise<void> {
    await Promise.all(
      this.providers.map(async (p) => {
        try {
          this.lastAccel.set(p.kind, await p.collect());
        } catch {
          this.lastAccel.set(p.kind, { kind: p.kind, label: p.label, available: false, reason: `${p.label} error`, cards: [] });
        }
      }),
    );
  }

  private accelUtil(s: Snapshot, kind: string): number {
    const a = s.accelerators.find((x) => x.kind === kind);
    return hasDevices(a) ? meanUtil(a.cards) : -1;
  }

  private accelMem(s: Snapshot, kind: string): number {
    const a = s.accelerators.find((x) => x.kind === kind);
    return hasDevices(a) ? meanMem(a.cards) : -1;
  }

  private toPoint(s: Snapshot): HistoryPoint {
    return {
      ts: s.ts,
      cpu: s.cpu.usage,
      memory: s.memory.used,
      npu: this.accelUtil(s, 'npu'),
      gpu: this.accelUtil(s, 'gpu'),
      npuMem: this.accelMem(s, 'npu'),
      gpuMem: this.accelMem(s, 'gpu'),
      netRx: s.net.rxRate,
      netTx: s.net.txRate,
      diskRead: s.disk.readRate ?? -1, // -1: nothing attributable, same as npu/gpu
      diskWrite: s.disk.writeRate ?? -1,
    };
  }
}
