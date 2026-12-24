import { readText } from './asyncfs';
import { MemoryMetrics } from '../core/types';

const PROC_MEMINFO = '/proc/meminfo';

function kb(bytesValue: number): number {
  // meminfo reports kB; store bytes.
  return bytesValue * 1024;
}

export async function readMemory(): Promise<MemoryMetrics> {
  const text = await readText(PROC_MEMINFO);
  if (text === null) {
    return { total: 0, used: 0, free: 0, cache: 0, buffers: 0, swapTotal: 0, swapUsed: 0 };
  }
  return parseMeminfo(text);
}

/** Pure so the arithmetic can be tested on a captured file, not a live one. */
export function parseMeminfo(text: string): MemoryMetrics {
  const map = new Map<string, number>();
  for (const line of text.split('\n')) {
    const m = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (m) {
      map.set(m[1], Number(m[2]));
    }
  }

  const get = (k: string) => map.get(k) ?? 0;
  const total = kb(get('MemTotal'));
  const free = kb(get('MemFree'));
  const buffers = kb(get('Buffers'));
  // MemAvailable is the modern, accurate "free-ish" figure.
  const available = map.has('MemAvailable') ? kb(get('MemAvailable')) : free + buffers + kb(get('Cached'));
  const cache = kb(get('Cached')) + kb(get('SReclaimable'));
  const shared = kb(get('Shmem'));
  // htop-style used: total - free - buffers - cache(reclaimable) - slab reclaimable
  const used = Math.max(0, total - available);
  const swapTotal = kb(get('SwapTotal'));
  const swapFree = kb(get('SwapFree'));
  const swapUsed = Math.max(0, swapTotal - swapFree);

  return {
    total,
    used,
    free,
    cache: Math.max(0, cache - shared),
    buffers,
    swapTotal,
    swapUsed,
  };
}
