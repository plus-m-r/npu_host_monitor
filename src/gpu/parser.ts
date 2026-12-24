import { AcceleratorCard } from '../accelerators/types';

const MiB = 1024 * 1024;

/**
 * The field order used when a caller does not ask for a specific set: exactly the
 * historical query, so captured fixtures keep parsing unchanged.
 */
export const NVIDIA_DEFAULT_FIELDS = [
  'index',
  'name',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'temperature.gpu',
  'power.draw',
  'pci.bus_id',
];

/** CSV query args for a given field list (numeric, no units, no header row). */
export function nvidiaArgs(fields: readonly string[]): string[] {
  return [`--query-gpu=${fields.join(',')}`, '--format=csv,noheader,nounits'];
}

/** Map a requested nvidia field to the AcceleratorCard property it fills. */
const FIELD_APPLIER: Record<string, (c: AcceleratorCard, raw: string | undefined) => void> = {
  name: (c, v) => (c.name = v?.trim()),
  'utilization.gpu': (c, v) => (c.utilPct = num(v)),
  'memory.used': (c, v) => (c.memUsed = (num(v) ?? 0) * MiB),
  'memory.total': (c, v) => (c.memTotal = (num(v) ?? 0) * MiB),
  'temperature.gpu': (c, v) => (c.tempC = num(v)),
  'power.draw': (c, v) => (c.powerW = num(v)),
  'power.limit': (c, v) => (c.powerLimitW = num(v)),
  'utilization.memory': (c, v) => (c.memUtilPct = num(v)),
  'encoder.utilization': (c, v) => (c.encoderPct = num(v)),
  'decoder.utilization': (c, v) => (c.decoderPct = num(v)),
  'fan.speed': (c, v) => (c.fanPct = num(v)),
  'pci.bus_id': (c, v) => (c.busId = v?.trim().toLowerCase()),
};

function num(s: string | undefined): number | undefined {
  if (s === undefined) {
    return undefined;
  }
  const t = s.trim();
  if (!t || /^\[.*\]$/.test(t)) {
    return undefined; // [N/A], [Not Supported]
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse `nvidia-smi --query-gpu ... --format=csv,noheader,nounits` output into
 * cards. The columns are positional against `fields` (the same list we asked
 * for), which lets the query carry only the enabled columns — a genuine "collect
 * what you display". Unsupported values become undefined rather than throwing.
 */
export function parseNvidiaCsv(text: string, fields: readonly string[] = NVIDIA_DEFAULT_FIELDS): AcceleratorCard[] {
  const cards: AcceleratorCard[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const f = line.split(',');
    const index = num(f[fields.indexOf('index')] ?? f[0]);
    if (index === undefined) {
      continue; // header or malformed
    }
    const card: AcceleratorCard = { kind: 'gpu', id: index };
    fields.forEach((name, i) => {
      const apply = FIELD_APPLIER[name];
      if (apply) {
        apply(card, f[i]);
      }
    });
    cards.push(card);
  }
  return cards;
}
