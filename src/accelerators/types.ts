// Unified accelerator model + provider contract.
//
// Design pattern: Strategy. NPU (Ascend) and GPU (NVIDIA) are interchangeable
// strategies behind one interface, so the sampler and UI never special-case a
// vendor. Adding a new accelerator is a new AcceleratorProvider, nothing else.

export type AcceleratorKind = 'npu' | 'gpu';

export interface AcceleratorCard {
  kind: AcceleratorKind;
  id: number;
  name?: string;
  health?: string;      // NPU: OK / Warning / Critical
  utilPct?: number;     // GPU utilization.gpu / NPU AICore(%)
  memUsed?: number;     // bytes (NPU: HBM preferred, else system Memory-Usage)
  memTotal?: number;    // bytes
  powerW?: number;
  tempC?: number;
  busId?: string;
  // Vendor-specific extras, present only where the tool reports them. Surfaced
  // as optional columns so a card can show AICore vs HBM, or GPU memory-util /
  // encoder / fan / power-limit, without any of them costing a second CLI call.
  aiCorePct?: number;   // NPU AICore(%) kept distinct from utilPct for clarity
  hbmUsed?: number;     // NPU HBM-Usage(MB) used, bytes
  hbmTotal?: number;    // bytes
  sysMemUsed?: number;  // NPU Memory-Usage(MB) used, bytes
  sysMemTotal?: number; // bytes
  memUtilPct?: number;  // GPU utilization.memory (%)
  encoderPct?: number;  // GPU encoder.utilization (%)
  decoderPct?: number;  // GPU decoder.utilization (%)
  fanPct?: number;      // GPU fan.speed (%)
  powerLimitW?: number; // GPU power.limit (W)
  procCount?: number;   // processes on this device (NPU process table / GPU compute)
}

export interface AcceleratorStatus {
  kind: AcceleratorKind;
  label: string;        // "Ascend NPU" / "NVIDIA GPU"
  available: boolean;
  reason?: string;
  cards: AcceleratorCard[];
}

export interface AcceleratorProvider {
  readonly kind: AcceleratorKind;
  readonly label: string;
  collect(): Promise<AcceleratorStatus>;
}

/**
 * The single rule for "this accelerator is worth showing": the tool actually
 * reported at least one device. Absent vendors \u2014 no CLI, no device, a failed or
 * unparseable query \u2014 contribute nothing to the panel, the status bar or the
 * history. The internal `reason` is a diagnostic string only; it is never
 * surfaced to the user, so a card can never read "not found".
 */
export function hasDevices(a: AcceleratorStatus | undefined | null): a is AcceleratorStatus {
  return Boolean(a && a.available && a.cards && a.cards.length > 0);
}

/** Mean utilisation across cards, or -1 when none report it. */
export function meanUtil(cards: AcceleratorCard[]): number {
  const vals = cards.map((c) => c.utilPct).filter((v): v is number => typeof v === 'number');
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : -1;
}

/** Mean device memory used across cards (bytes), or -1 when none report it. */
export function meanMem(cards: AcceleratorCard[]): number {
  const vals = cards.map((c) => c.memUsed).filter((v): v is number => typeof v === 'number');
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : -1;
}

export function maxTemp(cards: AcceleratorCard[]): number {
  const vals = cards.map((c) => c.tempC).filter((v): v is number => typeof v === 'number');
  return vals.length ? Math.max(...vals) : -1;
}
