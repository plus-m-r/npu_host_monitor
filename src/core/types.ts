// Core data model. This module knows nothing about VS Code or the OS:
// collectors fill these structures, the UI only reads them.

import { AcceleratorStatus } from '../accelerators/types';

export interface CpuMetrics {
  /** Number of logical cores. */
  cores: number;
  /** Overall utilisation, 0..100, between two samples. */
  usage: number;
  /** Per-core utilisation, 0..100. */
  perCore: number[];
  /** Load average 1 / 5 / 15 minutes. */
  load: [number, number, number];
}

export interface MemoryMetrics {
  total: number;      // bytes
  used: number;       // bytes, cache/buffers excluded (htop style)
  free: number;
  cache: number;      // page cache + reclaimable
  buffers: number;
  swapTotal: number;
  swapUsed: number;
}

export interface NetInterface {
  name: string;
  rxBytes: number;    // cumulative counter
  txBytes: number;
  rxRate: number;     // bytes per second
  txRate: number;
  physical: boolean;  // counted in the total when true
}

export interface NetMetrics {
  rxRate: number;     // bytes per second, physical interfaces only
  txRate: number;
  interfaces: NetInterface[];
}

export interface DiskDevice {
  name: string;       // e.g. sda, nvme0n1
  readBytes: number;  // cumulative
  writtenBytes: number;
  readRate: number;   // bytes per second
  writeRate: number;
}

export interface DiskMetrics {
  readRate: number;   // bytes per second, whole disks only
  writeRate: number;
  devices: DiskDevice[];
}

export interface NpuCard {
  id: number;
  name?: string;
  health?: string;            // OK / Critical / Warning
  powerW?: number;
  tempC?: number;
  aiCorePct?: number;         // AICore(%)
  memUsed?: number;           // Memory-Usage(MB) used, bytes
  memTotal?: number;          // bytes
  hbmUsed?: number;           // HBM-Usage(MB) used, bytes
  hbmTotal?: number;          // bytes
  busId?: string;
}

export interface NpuStatus {
  available: boolean;
  /** Human readable reason when available === false. */
  reason?: string;
  cards: NpuCard[];
}

export interface Snapshot {
  ts: number;                 // epoch millis
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  net: NetMetrics;
  disk: DiskMetrics;
  accelerators: AcceleratorStatus[];  // NPU / GPU / ... each a strategy result
}

/** A single scalar history used by the panel sparklines. */
export interface Series {
  ts: number[];
  values: number[];
}

/** The subset of a snapshot the UI charts over time. */
export interface HistoryPoint {
  ts: number;
  cpu: number;
  memory: number;     // used bytes
  npu: number;        // mean NPU util %, -1 if none
  gpu: number;        // mean GPU util %, -1 if none
  netRx: number;
  netTx: number;
  diskRead: number;
  diskWrite: number;
}
