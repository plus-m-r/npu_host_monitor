import { Snapshot, HistoryPoint } from './types';
import { Ring } from './ring';
import { CpuRaw, cpuUsagePct, indexById, readCpuRaw } from '../collectors/cpu';
import { readMemory } from '../collectors/memory';
import { computeNet, NetRawEntry, readNetRaw } from '../collectors/net';
import { computeDisk, DiskRawEntry, readDiskRaw } from '../collectors/disk';
import { meanAiCore } from '../npu/parser';
import { NpuSmi } from '../npu/smi';

export interface SamplerOptions {
  refreshIntervalSec: number;
  historyPoints: number;
  npuEnabled: boolean;
  npuCommand: string;
}

/**
 * Drives the collectors on a timer and emits snapshots. Reads are synchronous
 * against /proc and /sys; only npu-smi is asynchronous. The first tick seeds
 * the cumulative counters, so rates become meaningful from the second tick.
 */
export class Sampler {
  private timer?: NodeJS.Timeout;
  private prevCpu: CpuRaw | null = null;
  private prevNet: Map<string, NetRawEntry> | null = null;
  private prevDisk: Map<string, DiskRawEntry> | null = null;
  private prevTs = 0;
  private npu?: NpuSmi;
  private lastNpu: Snapshot['npu'] = { available: false, reason: 'not sampled yet', cards: [] };
  private lastNpuAt = 0;
  private running = false;

  readonly history: Ring;

  constructor(private opts: SamplerOptions, private onUpdate: (s: Snapshot) => void) {
    this.history = new Ring(opts.historyPoints);
    if (opts.npuEnabled) {
      this.npu = new NpuSmi({ command: opts.npuCommand, timeoutMs: Math.max(1500, opts.refreshIntervalSec * 1000) });
    }
  }

  start(): void {
    this.stop();
    const ms = Math.max(500, this.opts.refreshIntervalSec * 1000);
    // Prime once immediately, then on the interval.
    this.tick().catch(() => { /* never let a rejection kill the loop */ });
    this.timer = setInterval(() => { this.tick().catch(() => undefined); }, ms);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Force a refresh (used by the Refresh command). */
  async refreshNow(): Promise<void> {
    await this.tick();
  }

  private async tick(): Promise<void> {
    if (this.running) {
      return; // overlap guard when npu-smi is slow
    }
    this.running = true;
    try {
      const now = Date.now();
      const dt = this.prevTs > 0 ? Math.max(0.001, (now - this.prevTs) / 1000) : 0;

      const cpuRaw = readCpuRaw();
      const mem = readMemory();
      const netRaw = readNetRaw();
      const diskRaw = readDiskRaw();

      // NPU: sample at most once per tick, but never spawn concurrently.
      if (this.npu && (!this.lastNpuAt || now - this.lastNpuAt >= Math.max(1000, this.opts.refreshIntervalSec * 1000))) {
        try {
          this.lastNpu = await this.npu.collect();
        } catch {
          this.lastNpu = { available: false, reason: 'npu-smi error', cards: [] };
        }
        this.lastNpuAt = now;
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
        npu: this.lastNpu,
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

  private toPoint(s: Snapshot): HistoryPoint {
    return {
      ts: s.ts,
      cpu: s.cpu.usage,
      memory: s.memory.used,
      npu: meanAiCore(s.npu.cards),
      netRx: s.net.rxRate,
      netTx: s.net.txRate,
      diskRead: s.disk.readRate,
      diskWrite: s.disk.writeRate,
    };
  }
}
