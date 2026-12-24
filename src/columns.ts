// Column registry — the single source of truth for what every configurable
// table (top-processes, accelerator) can show, how it is labelled, how it is
// formatted, and — crucially — what a column *costs* to collect.
//
// Two things read this file and must stay in lock-step through the `id`
// contract:
//   1) the collector layer (nvidia-smi --query-gpu field set, /proc/<pid>/*
//      extra file reads), which looks at `src` and `q` to decide whether a
//      column justifies extra I/O;
//   2) the webview, which receives a slim {label, fmt, field, field2} view of
//      each enabled column and renders `row[col.field]` through the matching
//      formatter.
//
// "Extensible by design": adding a new metric column is one entry here plus —
// only if it needs a fresh file/query field — the collector that fills it.

import { AcceleratorKind } from './accelerators/types';

/**
 * The formatter the webview applies to a raw value. Keep the set small: adding
 * a case in `src/webview/html.ts`'s `fmtCell` is the whole frontend change.
 */
export type ColFmt =
  | 'int'        // plain integer
  | 'text'       // string, HTML-escaped
  | 'pct1'       // number → "12.3%"
  | 'pctInt'     // number → "12%"
  | 'bytes'      // number → "1.5 MB" (1 decimal)
  | 'bytesSmart' // number → "2.59 GB" (3 sig figs)
  | 'pairBytes'  // field / field2 as "3.2 GB / 80.0 GB"
  | 'pctRatio'   // field / field2 as "42%"
  | 'tempC'      // number → "46°C"
  | 'watt'       // number → "180 W"
  | 'dur'        // number of seconds → "1h20m" / "12s" / "3d4h"
  | 'devId';     // kind+id from the card itself, not a specific field

/** One configurable column. */
export interface ColDef {
  id: string;
  /** Column header shown to the user. */
  label: string;
  fmt: ColFmt;
  /** Property name on the row object (ProcSample / AcceleratorCard). */
  field: string;
  /** Second property, for `pairBytes` / `pctRatio` columns. */
  field2?: string;
  /**
   * Process columns only: the extra per-pid file this column reads beyond the
   * always-read `/proc/<pid>/stat`. `undefined` means the value comes from
   * stat and is therefore free of extra I/O cost.
   */
  src?: 'status' | 'cmdline' | 'io';
  /**
   * Accelerator columns: NVIDIA `--query-gpu` field(s) this column needs. Only
   * the GPU provider consults this — the whole field set sent to nvidia-smi is
   * the union of the enabled columns' `q`, which is how hiding a column really
   * does cut the CLI work. NPU parses the fixed table, so it ignores `q`.
   */
  q?: string[];
  /** Restrict to specific accelerator kinds; undefined = applies to any kind. */
  kinds?: AcceleratorKind[];
}

/** The slim shape sent over the webview boundary (no collection metadata). */
export interface ColView {
  label: string;
  fmt: ColFmt;
  field: string;
  field2?: string;
  /**
   * Kept for accelerator columns so the webview can drop a vendor-only column
   * (HBM on a GPU card, say) without re-importing the whole registry. Not
   * collection metadata — `src`/`q` are what stay behind the boundary.
   */
  kinds?: AcceleratorKind[];
}

export function toColView(c: ColDef): ColView {
  const v: ColView = { label: c.label, fmt: c.fmt, field: c.field };
  if (c.field2) {
    v.field2 = c.field2;
  }
  if (c.kinds) {
    v.kinds = c.kinds;
  }
  return v;
}

// ----- process columns -------------------------------------------------------

/**
 * `state`/`ppid`/`nice`/`threads`/`vsize`/`startTime` all come out of the same
 * `/proc/<pid>/stat` line the walk already reads, so their presence in the
 * config adds no file I/O. `user`/`swap` (from `/proc/<pid>/status`),
 * `ioR`/`ioW` (from `/proc/<pid>/io`) and `cmdline` (from `/proc/<pid>/cmdline`)
 * DO cost a read — but only for survivor rows and only when enabled.
 */
export const PROC_COLUMNS: ColDef[] = [
  { id: 'pid',     label: 'PID',   fmt: 'int',        field: 'pid' },
  { id: 'user',    label: 'User',  fmt: 'text',       field: 'user',  src: 'status' },
  { id: 'name',    label: 'Name',  fmt: 'text',       field: 'name' },
  { id: 'state',   label: 'S',     fmt: 'text',       field: 'state' },
  { id: 'cpu',     label: 'CPU',   fmt: 'pct1',       field: 'cpuPct' },
  { id: 'mem',     label: 'MEM',   fmt: 'pct1',       field: 'memPct' },
  { id: 'rss',     label: 'RSS',   fmt: 'bytesSmart', field: 'rss' },
  { id: 'vsize',   label: 'VIRT',  fmt: 'bytesSmart', field: 'vsize' },
  { id: 'ppid',    label: 'PPID',  fmt: 'int',        field: 'ppid' },
  { id: 'threads', label: 'THR',   fmt: 'int',        field: 'threads' },
  { id: 'nice',    label: 'NI',    fmt: 'int',        field: 'nice' },
  { id: 'etime',   label: 'AGE',   fmt: 'dur',        field: 'ageSec' },
  { id: 'swap',    label: 'SWAP',  fmt: 'bytesSmart', field: 'swap',    src: 'status' },
  { id: 'ioR',     label: 'Disk R', fmt: 'bytes',     field: 'ioRead',  src: 'io' },
  { id: 'ioW',     label: 'Disk W', fmt: 'bytes',     field: 'ioWrite', src: 'io' },
  { id: 'cmdline', label: 'CMD',   fmt: 'text',       field: 'cmdline', src: 'cmdline' },
];

export const DEFAULT_PROC_COLUMNS = ['pid', 'user', 'name', 'cpu', 'mem', 'rss'];

/** Extra files a set of process columns needs beyond the base stat read. */
export function procSources(ids: readonly string[]): Set<'status' | 'cmdline' | 'io'> {
  const need = new Set<'status' | 'cmdline' | 'io'>();
  for (const id of ids) {
    const src = PROC_COLUMNS.find((c) => c.id === id)?.src;
    if (src) {
      need.add(src);
    }
  }
  return need;
}

// ----- accelerator columns ---------------------------------------------------

/**
 * Fields that appear in both `npu` and `gpu` cards (util, memory, temp, ...)
 * plus a set of vendor-only ones tagged by `kinds`. `q` names the NVIDIA query
 * field so the CLI can be asked for exactly this subset. The NPU side reads the
 * whole `npu-smi info` table anyway, so `q` is empty or absent there — but the
 * kind tag still controls whether the column is offered for that provider.
 */
export const ACCEL_COLUMNS: ColDef[] = [
  { id: 'dev',    label: 'Dev',    fmt: 'devId',     field: 'id' },
  { id: 'name',   label: 'Name',   fmt: 'text',      field: 'name',        q: ['name'] },
  { id: 'health', label: 'Health', fmt: 'text',      field: 'health',      kinds: ['npu'] },
  { id: 'util',   label: 'Util',   fmt: 'pctInt',    field: 'utilPct',     q: ['utilization.gpu'] },
  { id: 'aiCore', label: 'AICore', fmt: 'pctInt',    field: 'aiCorePct',   kinds: ['npu'] },
  { id: 'mem',    label: 'Memory', fmt: 'pairBytes', field: 'memUsed',     field2: 'memTotal', q: ['memory.used', 'memory.total'] },
  { id: 'memPct', label: 'Mem%',   fmt: 'pctRatio',  field: 'memUsed',     field2: 'memTotal', q: ['memory.used', 'memory.total'] },
  { id: 'hbm',    label: 'HBM',    fmt: 'pairBytes', field: 'hbmUsed',     field2: 'hbmTotal',  kinds: ['npu'] },
  { id: 'sysMem', label: 'Mem-Use',fmt: 'pairBytes', field: 'sysMemUsed',  field2: 'sysMemTotal', kinds: ['npu'] },
  { id: 'temp',   label: 'Temp',   fmt: 'tempC',     field: 'tempC',       q: ['temperature.gpu'] },
  { id: 'power',  label: 'Power',  fmt: 'watt',      field: 'powerW',      q: ['power.draw'] },
  { id: 'plim',   label: 'Power Cap', fmt: 'watt',   field: 'powerLimitW', q: ['power.limit'], kinds: ['gpu'] },
  { id: 'memUtil',label: 'Mem Util',  fmt: 'pctInt', field: 'memUtilPct',  q: ['utilization.memory'], kinds: ['gpu'] },
  { id: 'enc',    label: 'Encode', fmt: 'pctInt',    field: 'encoderPct',  q: ['encoder.utilization'], kinds: ['gpu'] },
  { id: 'dec',    label: 'Decode', fmt: 'pctInt',    field: 'decoderPct',  q: ['decoder.utilization'], kinds: ['gpu'] },
  { id: 'fan',    label: 'Fan',    fmt: 'pctInt',    field: 'fanPct',      q: ['fan.speed'], kinds: ['gpu'] },
  { id: 'bus',    label: 'Bus',    fmt: 'text',      field: 'busId',       q: ['pci.bus_id'] },
];

export const DEFAULT_ACCEL_COLUMNS = ['dev', 'name', 'health', 'util', 'mem', 'temp', 'power'];

/**
 * The `--query-gpu` field set for the enabled columns: always `index`, plus the
 * union of every `q` an enabled (GPU-compatible) column requests. This is what
 * turns "user disabled the Encode column" into "nvidia-smi no longer computes
 * encoder.utilization". Order is stable so the parser can rely on the header.
 */
export function nvidiaQueryFields(ids: readonly string[]): string[] {
  const out = new Set<string>(['index']);
  for (const id of ids) {
    const c = ACCEL_COLUMNS.find((x) => x.id === id);
    if (!c?.q) {
      continue;
    }
    if (c.kinds && !c.kinds.includes('gpu')) {
      continue;
    }
    for (const f of c.q) {
      out.add(f);
    }
  }
  // Keep a deterministic order: registry order first, then extras.
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const c of ACCEL_COLUMNS) {
    if (!c.q) continue;
    for (const f of c.q) {
      if (out.has(f) && !seen.has(f)) {
        seen.add(f);
        ordered.push(f);
      }
    }
  }
  for (const f of out) {
    if (!seen.has(f)) ordered.push(f);
  }
  return ordered;
}

/** Resolve configured ids back to ColDefs, ignoring unknown ones, config-order. */
export function selectCols(registry: ColDef[], ids: readonly string[]): ColDef[] {
  const byId = new Map(registry.map((c) => [c.id, c]));
  const out: ColDef[] = [];
  for (const id of ids) {
    const c = byId.get(id);
    if (c) {
      out.push(c);
    }
  }
  return out;
}

/** True when at least one card has a non-empty value for this column. */
export function accelColHasData(col: ColDef, cards: Array<Record<string, unknown>>): boolean {
  if (col.fmt === 'devId') return true;
  return cards.some((c) => {
    const v = c[col.field];
    const w = col.field2 ? c[col.field2] : undefined;
    return (v !== undefined && v !== null && v !== '') || (w !== undefined && w !== null && w !== '');
  });
}
