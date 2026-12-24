import { Snapshot, HistoryPoint } from './types';
import { Ring } from './ring';
import { CpuRaw, cpuUsagePct, indexById, readCpuRaw } from '../collectors/cpu';
import { readMemory } from '../collectors/memory';
import { computeNet, NetRawEntry, readNetRaw } from '../collectors/net';
import { computeDisk, DiskRawEntry, readDiskRaw } from '../collectors/disk';
import { AcceleratorProvider, AcceleratorStatus, meanUtil } from '../accelerators/types';
import { AscendProvider } from '../accelerators/npuProvider';
import { NvidiaProvider } from '../accelerators/gpuProvider';

export interface SamplerOptions {
  refreshIntervalSec: number;
  historyPoints: number;
  npuEnabled: boolean;
  npuCommand: string;
  gpuEnabled: boolean;
  gpuCommand: string;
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
      this.providers.push(new NvidiaProvider({ command: opts.gpuCommand, timeoutMs }));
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

      const cpuRaw = readCpuRaw();
      const mem = readMemory();
      const netRaw = readNetRaw();
      const diskRaw = readDiskRaw();

      // Refresh accelerators at most once per tick, never concurrently.
      if (this.providers.length && now - this.lastAccelAt >= Math.max(1000, this.opts.refreshIntervalSec * 1000)) {
        await this.sampleAccelerators();
        this.lastAccelAt = now;
      }

      let usage = 0;
      const perCore: number[] = [];
      if (this.prevCpu && dt > 0) {
        if (cpuRaw.aggregate && this.prevCpu.aggregate) {
          usage = cpuUsagePct(this.prevCpu.aggregate, cpuRaw.aggregate);
        }
        const prevCores = indexById(this.prevCpu.cores);
        for (const c of cpuRaw.cores) {
          const p = prevCores.get(c.id);
          perCore.push(p ? cpuUsagePct(p, c) : 0);
        }
      } else {
        perCore.length = cpuRaw.cores.length;
      }

      const net = computeNet(this.prevNet, netRaw, dt);
      const disk = computeDisk(this.prevDisk, diskRaw, dt);
      const physical = net.filter((n) => n.physical);

      const snap: Snapshot = {
        ts: now,
        cpu: { cores: cpuRaw.cores.length, usage, perCore, load: cpuRaw.load },
        memory: mem,
        net: {
          rxRate: physical.reduce((a, n) => a + n.rxRate, 0),
          txRate: physical.reduce((a, n) => a + n.txRate, 0),
          interfaces: net,
        },
        disk: {
          readRate: disk.reduce((a, d) => a + d.readRate, 0),
          writeRate: disk.reduce((a, d) => a + d.writeRate, 0),
          devices: disk,
        },
        accelerators: this.providers.map((p) => this.lastAccel.get(p.kind) ?? { kind: p.kind, label: p.label, available: false, reason: 'not sampled yet', cards: [] }),
      };

      this.prevCpu = cpuRaw;
      this.prevNet = netRaw;
      this.prevDisk = diskRaw;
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
    return a && a.available ? meanUtil(a.cards) : -1;
  }

  private toPoint(s: Snapshot): HistoryPoint {
    return {
      ts: s.ts,
      cpu: s.cpu.usage,
      memory: s.memory.used,
      npu: this.accelUtil(s, 'npu'),
      gpu: this.accelUtil(s, 'gpu'),
      netRx: s.net.rxRate,
      netTx: s.net.txRate,
      diskRead: s.disk.readRate,
      diskWrite: s.disk.writeRate,
    };
  }
}
