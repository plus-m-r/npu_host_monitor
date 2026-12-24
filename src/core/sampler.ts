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
}

/**
 * Facade over all collectors. Reads /proc and /sys synchronously; accelerators
 * (NPU/GPU) run their CLI asynchronously through the AcceleratorProvider
 * strategy. The first tick seeds cumulative counters, so rates are meaningful
 * from the second tick.
 */
export class Sampler {
  private timer?: NodeJS.Timeout;
  private prevCpu: CpuRaw | null = null;
  private prevNet: Map<string, NetRawEntry> | null = null;
  private prevDisk: Map<string, DiskRawEntry> | null = null;
  private prevProcs: Map<number, ProcSample> = new Map();
  private prevCgroup: CGroupInfo | null = null;
  private readonly procUsers = new UserNames();
  private prevTs = 0;
  private running = false;

  private readonly providers: AcceleratorProvider[] = [];
  private readonly lastAccel = new Map<string, AcceleratorStatus>();
  private lastAccelAt = 0;

  readonly history: Ring;

  constructor(private opts: SamplerOptions, private onUpdate: (s: Snapshot) => void) {
    this.history = new Ring(opts.historyPoints);
    const timeoutMs = Math.max(1500, opts.refreshIntervalSec * 1000);
    if (opts.npuEnabled) {
      this.providers.push(new AscendProvider({ command: opts.npuCommand, timeoutMs }));
    }
    if (opts.gpuEnabled) {
      this.providers.push(new NvidiaProvider({ command: opts.gpuCommand, timeoutMs, columns: opts.accelColumns }));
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
      const [cpuRaw, mem, netRaw, diskRaw, containerHint] = await Promise.all([
        readCpuRaw(),
        readMemory(),
        readNetRaw(),
        readDiskRaw(),
        initContainer(),
      ]);
      mem.origin = 'meminfo';

      // Whose resources are we allowed to report? Read-only cgroup files, all of
      // them best effort: a container may hide or remap any of this, which must
      // degrade to host-wide numbers rather than to an error.
      const cg = this.opts.scopeMode === 'host' ? emptyCGroup() : await readCGroup();
      const hostCores = cpuRaw.cores.length;
      const scope = resolveScope(cg, hostCores, mem.total, {
        mode: this.opts.scopeMode,
        containerHint,
      });

      // Only touch /proc/<pid> when someone actually wants the list; this is the
      // most expensive part of a tick, so the shared backend reads it once. A
      // confined cgroup additionally narrows the walk to its own pids, which is
      // both honest and far cheaper than scanning the host.
      const pids = scope.confined && cg.procs ? new Set(cg.procs) : null;
      const procRaw = this.opts.processTop > 0 ? await readProcRaw(pids) : [];

      // Refresh accelerators at most once per tick, never concurrently.
      if (this.providers.length && now - this.lastAccelAt >= Math.max(1000, this.opts.refreshIntervalSec * 1000)) {
        await this.sampleAccelerators();
        this.lastAccelAt = now;
      }

      // Host-wide CPU figures are always computed: they are the fallback when a
      // cgroup has no readable counter, and the reference line a container view
      // needs to show so nobody mistakes the two for each other.
      let hostUsage = 0;
      const hostPerCore: number[] = [];
      if (this.prevCpu && dt > 0) {
        if (cpuRaw.aggregate && this.prevCpu.aggregate) {
          hostUsage = cpuUsagePct(this.prevCpu.aggregate, cpuRaw.aggregate);
        }
        const prevCores = indexById(this.prevCpu.cores);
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
        const cgPct = cgroupCpuPct(this.prevCgroup?.cpuUsageUsec ?? null, cg.cpuUsageUsec, dt, scope.cores);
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

      const net = await computeNet(this.prevNet, netRaw, dt);
      const diskDevices = computeDisk(this.prevDisk, diskRaw, dt);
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
        const io = cgroupIoRates(this.prevCgroup, cg, dt);
        readRate = io ? io.read : null;
        writeRate = io ? io.written : null;
        devices = []; // io.stat gives one aggregate per device class, not diskstats names
      }

      let processes: ProcSample[] = [];
      if (this.opts.processTop > 0 && dt > 0) {
        processes = topProcesses(this.prevProcs, procRaw, { limit: this.opts.processTop, memTotal: memory.total, dt });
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
          this.prevCgroup?.cpuThrottledUsec ?? null,
          cg.cpuThrottledUsec,
          dt,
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

      this.prevCpu = cpuRaw;
      this.prevNet = netRaw;
      this.prevDisk = diskRaw;
      this.prevCgroup = cg;
      this.prevProcs = this.opts.processTop > 0 ? indexProcesses(procRaw) : new Map();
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
