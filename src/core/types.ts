// Core data model. This module knows nothing about VS Code or the OS:
// collectors fill these structures, the UI only reads them.

import { AcceleratorStatus } from '../accelerators/types';

export interface CpuMetrics {
  /** Number of logical cores in scope (the cgroup budget when confined). */
  cores: number;
  /** Overall utilisation, 0..100, between two samples, relative to `cores`. */
  usage: number;
  /** Per-core utilisation, 0..100. Empty for a quota-only container. */
  perCore: number[];
  /** Host core ids `perCore` refers to, when they are not 0..n-1. */
  perCoreIds?: number[];
  /** Load average 1 / 5 / 15 minutes. Not namespaced: always a host figure. */
  load: [number, number, number];
  /** Logical cores the machine really has, for the "of N cores" label. */
  hostCores: number;
  /** True when `usage` came from cgroup accounting rather than /proc/stat. */
  cgroupScoped?: boolean;
}

export interface MemoryMetrics {
  total: number;      // bytes
  used: number;       // bytes, cache/buffers excluded (htop style)
  free: number;
  cache: number;      // page cache + reclaimable
  buffers: number;
  swapTotal: number;
  swapUsed: number;
  /** Where the numbers came from: host meminfo or the own cgroup budget. */
  origin?: 'meminfo' | 'cgroup';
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
  /**
   * bytes per second, whole disks only. Null when we are confined to a cgroup
   * that has no io accounting of its own: the host's diskstats are then not
   * ours to report, so nothing is shown instead of a wrong number.
   */
  readRate: number | null;
  writeRate: number | null;
  devices: DiskDevice[];
}

/**
 * One process: cumulative counters straight from /proc/<pid>/stat plus the
 * derived figures filled in while ranking. `cpuPct` is percent of a single
 * core (htop convention), `memPct` the share of MemTotal.
 */
export interface ProcSample {
  pid: number;
  name: string;
  cpuTicks: number;   // utime + stime, cumulative
  rss: number;        // bytes
  cpuPct?: number;
  memPct?: number;
  user?: string;
  // Fields that come free from the one /proc/<pid>/stat read already done during
  // the walk, so exposing them as columns costs no extra I/O.
  state?: string;     // R/S/D/Z/T/I (field 3)
  ppid?: number;      // parent pid (field 4)
  nice?: number;      // scheduling niceness (field 19)
  threads?: number;   // thread count (field 20)
  startTime?: number; // boot-relative ticks at exec (field 22)
  vsize?: number;     // virtual memory bytes (field 23)
  // Fields that need an EXTRA per-pid file, therefore read only for the ranked
  // survivors and only when a visible column asks for them ("灵活采集").
  cmdline?: string;   // full argv from /proc/<pid>/cmdline
  ioRead?: number;    // bytes read, /proc/<pid>/io rchar
  ioWrite?: number;   // bytes written, /proc/<pid>/io wchar
  swap?: number;      // bytes, /proc/<pid>/status Swap
  ageSec?: number;    // seconds since exec, from /proc/uptime + startTime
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

/**
 * Whose resources the snapshot actually describes. Inside a container the
 * kernel still reports host-wide /proc, so any figure reshaped by a cgroup
 * limit must be labelled or it reads as a bug.
 */
export interface ResourceScope {
  confined: boolean;
  kind: 'container' | 'host';
  cgroupVersion: 1 | 2 | 0;
  path: string;
  /** Logical cores this process may really use, fractional for a CPU quota. */
  cores: number;
  hostCores: number;
  /** Effective memory budget, null when unbounded. */
  memLimit: number | null;
  hostMemTotal: number;
  cpuSet: number[] | null;
  cpuQuota: number | null;
  /** Processes inside this cgroup, null when unreadable. */
  procs: number | null;
  /** True when disk I/O is charged to the cgroup rather than the whole host. */
  ioScoped: boolean;
  /** Share of the interval spent throttled, 0..100; null when unknown. */
  throttlePct?: number | null;
  /** Host-wide figures, kept so a confined view can still reference them. */
  host?: { cpuUsage: number; memUsed: number; memTotal: number };
  detail: string;
}

export interface Snapshot {
  ts: number;                 // epoch millis
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  net: NetMetrics;
  disk: DiskMetrics;
  accelerators: AcceleratorStatus[];  // NPU / GPU / ... each a strategy result
  processes: ProcSample[];    // top-N by CPU and by memory over the interval
  scope: ResourceScope;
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
  npuMem: number;     // mean NPU device memory used bytes, -1 if none
  gpuMem: number;     // mean GPU device memory used bytes, -1 if none
  netRx: number;
  netTx: number;
  diskRead: number;   // -1 when nothing is attributable to us
  diskWrite: number;
}
