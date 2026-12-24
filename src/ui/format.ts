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

/**
 * Byte rate with a per-second suffix, e.g. 1048576 -> "1.0 MB/s".
 * null means "not ours to know" (a confined cgroup without io accounting).
 */
export function rate(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined ? '—' : `${bytes(n, digits)}/s`;
}

/**
 * Byte count carrying about three significant digits. A fixed single decimal
 * at GB scale is a 100 MB step, which makes a genuinely live figure look
 * frozen, so memory surfaces use this instead of `bytes`.
 */
export function bytesSmart(n: number): string {
  if (!Number.isFinite(n) || n <= 0) {
    return '0 B';
  }
  const T = 1024 ** 4;
  const G = 1024 ** 3;
  const M = 1024 ** 2;
  const K = 1024;
  if (n >= T) {
    return `${(n / T).toFixed(2)} TB`;
  }
  if (n >= G) {
    return `${(n / G).toFixed(2)} GB`;
  }
  if (n >= M) {
    return `${(n / M).toFixed(1)} MB`;
  }
  if (n >= K) {
    return `${(n / K).toFixed(0)} KB`;
  }
  return `${Math.round(n)} B`;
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

/** 0..100 with one decimal, so slow-moving gauges still visibly tick. */
export function pct1(n: number): string {
  return `${Number.isFinite(n) ? n.toFixed(1) : '0.0'}%`;
}
