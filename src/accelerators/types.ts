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
  memUsed?: number;     // bytes
  memTotal?: number;    // bytes
  powerW?: number;
  tempC?: number;
  busId?: string;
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

/** Mean utilisation across cards, or -1 when none report it. */
export function meanUtil(cards: AcceleratorCard[]): number {
  const vals = cards.map((c) => c.utilPct).filter((v): v is number => typeof v === 'number');
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : -1;
}

export function maxTemp(cards: AcceleratorCard[]): number {
  const vals = cards.map((c) => c.tempC).filter((v): v is number => typeof v === 'number');
  return vals.length ? Math.max(...vals) : -1;
}
