import { HistoryPoint } from './types';

/**
 * Fixed-capacity ring buffer of history points, used only for the panel
 * sparklines. Nothing is persisted to disk in the MVP.
 */
export class Ring {
  private buf: HistoryPoint[] = [];

  constructor(private readonly capacity: number) {}

  push(p: HistoryPoint): void {
    if (this.capacity <= 0) {
      return;
    }
    this.buf.push(p);
    if (this.buf.length > this.capacity) {
      this.buf.shift();
    }
  }

  get size(): number {
    return this.buf.length;
  }

  /** Oldest first. */
  all(): HistoryPoint[] {
    return this.buf.slice();
  }

  clear(): void {
    this.buf = [];
  }
}
