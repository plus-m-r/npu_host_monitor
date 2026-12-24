// Wire protocol for the "many frontends, one backend" sharing layer.
//
// Each VS Code window on a host runs its own extension host process, so every
// window would otherwise spawn its own npu-smi / nvidia-smi samplers. Instead
// one process elects itself as the backend and runs the single Sampler, then
// streams snapshots over a Unix domain socket to the other windows
// (frontends). Messages are newline-delimited JSON so a socket stream can be
// framed without a length header.

import { HistoryPoint, Snapshot } from '../core/types';

/** Backend -> frontend. */
export type ServerMessage =
  /** Sent once when a frontend (re)connects so its charts are instantly warm. */
  | { type: 'hello'; pid: number; snapshot: Snapshot; history: HistoryPoint[] }
  /** Sent on every sample tick; `point` is the newest history sample. */
  | { type: 'tick'; snapshot: Snapshot; point: HistoryPoint | null }
  /** Backend restarted sampling (config change); frontends should drop history. */
  | { type: 'reset' };

/** Frontend -> backend. */
export type ClientMessage = { type: 'refresh' };

export function encode(msg: ServerMessage | ClientMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

/**
 * Incremental NDJSON framer. Feed raw socket chunks; whole objects are parsed
 * and delivered. Tolerates a JSON message split across multiple reads and
 * ignores malformed lines so one bad frame never kills the stream.
 */
export class LineFramer<T> {
  private buf = '';

  constructor(private readonly onMessage: (m: T) => void) {}

  feed(chunk: Buffer | string): void {
    this.buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) {
        continue;
      }
      try {
        this.onMessage(JSON.parse(line) as T);
      } catch {
        // Skip a corrupt frame rather than tearing down the connection.
      }
    }
    // Guard against unbounded growth if the peer stalls without a newline.
    if (this.buf.length > 8 * 1024 * 1024) {
      this.buf = '';
    }
  }
}
