const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Human byte count, e.g. 1536 -> "1.5 KB". */
export function bytes(n: number, digits = 1): string {
  if (!Number.isFinite(n) || n <= 0) {
    return '0 B';
  }
  let i = 0;
  let v = n;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : digits)} ${UNITS[i]}`;
}

/** Byte rate with a per-second suffix, e.g. 1048576 -> "1.0 MB/s". */
export function rate(n: number, digits = 1): string {
  return `${bytes(n, digits)}/s`;
}

/** 0..100 -> integer string with no trailing decimals. */
export function pct(n: number): string {
  if (!Number.isFinite(n)) {
    return '0%';
  }
  return `${Math.round(n)}%`;
}

export function one(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0';
}
