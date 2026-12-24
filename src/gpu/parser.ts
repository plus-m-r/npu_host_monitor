import { AcceleratorCard } from '../accelerators/types';

const MiB = 1024 * 1024;

/**
 * Fields requested from `nvidia-smi --query-gpu`, in order.
 * Using the CSV query interface avoids fragile box-table parsing entirely.
 */
export const NVIDIA_QUERY =
  'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,pci.bus_id';

export const NVIDIA_ARGS = [
  `--query-gpu=${NVIDIA_QUERY}`,
  '--format=csv,noheader,nounits',
];

function num(s: string): number | undefined {
  const t = s.trim();
  if (!t || /^\[.*\]$/.test(t)) {
    return undefined; // [N/A], [Not Supported]
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse `nvidia-smi` CSV output into cards. One GPU per line.
 * Tolerates missing power/temp (older drivers, some MIG setups) by leaving
 * those fields undefined rather than throwing.
 */
export function parseNvidiaCsv(text: string): AcceleratorCard[] {
  const cards: AcceleratorCard[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const f = line.split(',');
    if (f.length < 5) {
      continue;
    }
    const index = num(f[0]);
    if (index === undefined) {
      continue; // header or malformed
    }
    const card: AcceleratorCard = {
      kind: 'gpu',
      id: index,
      name: f[1].trim(),
      utilPct: num(f[2]),
      memUsed: (num(f[3]) ?? 0) * MiB,
      memTotal: (num(f[4]) ?? 0) * MiB,
    };
    if (f.length > 5) {
      card.tempC = num(f[5]);
    }
    if (f.length > 6) {
      card.powerW = num(f[6]);
    }
    if (f.length > 7 && f[7].trim()) {
      card.busId = f[7].trim().toLowerCase();
    }
    cards.push(card);
  }
  return cards;
}
