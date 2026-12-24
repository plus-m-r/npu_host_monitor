// Many frontends, one backend.
//
// On a given host every VS Code window activates this extension in its own
// process, and each activation would otherwise run a full Sampler (repeated
// npu-smi / nvidia-smi forks are the expensive part). MonitorService makes all
// windows cooperate through one Unix domain socket:
//
//   - the first process to bind the socket becomes the OWNER (backend): it runs
//     the single Sampler and broadcasts every snapshot to its clients;
//   - every other process becomes a FOLLOWER (frontend): it connects, receives
//     the shared snapshots, and only re-elects itself as owner if the backend
//     dies (socket closes / a stale socket is found).
//
// Both roles feed the same `onUpdate(snapshot, history)` callback, so the UI
// layer (status bar + panel) does not care whether it is the backend or not.

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Sampler, SamplerOptions } from '../core/sampler';
import { Ring } from '../core/ring';
import { HistoryPoint, Snapshot } from '../core/types';
import { ClientMessage, LineFramer, ServerMessage, encode } from './protocol';

export type MonitorRole = 'owner' | 'follower';

export interface MonitorHandlers {
  /** Fired on every fresh snapshot, with the current history for the charts. */
  onUpdate(snapshot: Snapshot, history: HistoryPoint[]): void;
  onRole?(role: MonitorRole): void;
  log?(msg: string): void;
}

/** Number of failed connect attempts before a leftover socket is deemed stale. */
const STALE_TRIES = 5;
const STALE_RETRY_MS = 400;

/**
 * Per-user socket path. Every window on the same host (local or remote) shares
 * it, while different hosts keep their own filesystem and different users are
 * isolated by uid. Keyed on uid so a shared /tmp cannot cross users.
 */
export function monitorSocketPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const base = runtimeDir && fs.existsSync(runtimeDir) ? runtimeDir : os.tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'shared';
  return path.join(base, `npu-host-monitor-${uid}.sock`);
}

export class MonitorService {
  private role: MonitorRole | undefined;
  private server?: net.Server;
  private readonly clients = new Set<net.Socket>();
  private client?: net.Socket;
  private sampler?: Sampler;
  private lastSnapshot?: Snapshot;
  private readonly ring: Ring;
  private timer?: NodeJS.Timeout;
  private disposed = false;

  constructor(
    private readonly sockPath: string,
    private readonly sample: SamplerOptions,
    private readonly h: MonitorHandlers,
  ) {
    this.ring = new Ring(Math.max(sample.historyPoints, 1));
  }

  start(): void {
    this.elect();
  }

  /** Ask for an immediate re-sample (owner runs it, follower requests it). */
  refresh(): void {
    if (this.role === 'owner') {
      void this.sampler?.refreshNow();
      return;
    }
    if (this.client && this.client.writable) {
      try {
        this.client.write(encode({ type: 'refresh' } as ClientMessage));
      } catch {
        /* ignore; next tick still arrives */
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.sampler?.stop();
    for (const c of this.clients) {
      try {
        c.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    try {
      this.client?.destroy();
    } catch {
      /* ignore */
    }
    this.client = undefined;
    const owned = this.role === 'owner';
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* ignore */
      }
      this.server = undefined;
    }
    // Only the owner owns the socket file; removing it lets a follower bind fast.
    if (owned) {
      try {
        fs.unlinkSync(this.sockPath);
      } catch {
        /* ignore */
      }
    }
  }

  // ----- election -----------------------------------------------------------

  private elect(): void {
    if (this.disposed) {
      return;
    }
    const server = net.createServer((sock) => this.onClientConnected(sock));
    server.on('error', (err: NodeJS.ErrnoException) => {
      server.close();
      if (this.role === 'owner') {
        this.h.log?.(`backend socket error: ${err.code}`);
        return;
      }
      if (err.code === 'EADDRINUSE') {
        // Another process already bound it -> try to follow it.
        this.tryFollow(0);
      } else {
        this.h.log?.(`bind failed (${err.code}), retrying election`);
        this.after(1000, () => this.elect());
      }
    });
    server.listen(this.sockPath, () => {
      if (this.disposed) {
        server.close();
        return;
      }
      this.server = server;
      try {
        fs.chmodSync(this.sockPath, 0o600);
      } catch {
        /* best effort; socket is under a private runtime dir already */
      }
      this.becomeOwner();
    });
  }

  /** Connect to an existing backend; if none is alive, reclaim the socket. */
  private tryFollow(tries: number): void {
    if (this.disposed) {
      return;
    }
    const sock = net.connect(this.sockPath);
    const onError = (err: NodeJS.ErrnoException): void => {
      sock.removeListener('connect', onConnect);
      sock.destroy();
      if (tries >= STALE_TRIES) {
        // Repeated refusals => leftover socket from a crashed backend.
        this.h.log?.('no live backend found; taking over');
        try {
          fs.unlinkSync(this.sockPath);
        } catch {
          /* ignore */
        }
        this.elect();
        return;
      }
      this.after(STALE_RETRY_MS, () => this.tryFollow(tries + 1));
    };
    const onConnect = (): void => {
      sock.removeListener('error', onError);
      this.attachFollower(sock);
    };
    sock.once('error', onError);
    sock.once('connect', onConnect);
  }

  private after(ms: number, fn: () => void): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      fn();
    }, ms);
  }

  // ----- owner --------------------------------------------------------------

  private becomeOwner(): void {
    this.role = 'owner';
    this.h.log?.(`running as shared backend (owner, pid ${process.pid})`);
    this.h.onRole?.('owner');
    this.sampler = new Sampler(this.sample, (snap) => this.onSampled(snap));
    this.sampler.start();
  }

  private onSampled(snap: Snapshot): void {
    this.lastSnapshot = snap;
    const history = this.sampler?.history.all() ?? [];
    const point = history.length ? history[history.length - 1] : null;
    const msg: ServerMessage = { type: 'tick', snapshot: snap, point };
    const line = encode(msg);
    for (const c of this.clients) {
      try {
        c.write(line);
      } catch {
        this.clients.delete(c);
      }
    }
    this.h.onUpdate(snap, history);
  }

  private onClientConnected(sock: net.Socket): void {
    this.clients.add(sock);
    sock.on('close', () => this.clients.delete(sock));
    sock.on('error', () => this.clients.delete(sock));
    const framer = new LineFramer<ClientMessage>((m) => {
      if (m.type === 'refresh') {
        void this.sampler?.refreshNow();
      }
    });
    sock.on('data', (chunk) => framer.feed(chunk));
    // Warm the new frontend immediately.
    if (this.lastSnapshot) {
      const msg: ServerMessage = {
        type: 'hello',
        pid: process.pid,
        snapshot: this.lastSnapshot,
        history: this.sampler?.history.all() ?? [],
      };
      try {
        sock.write(encode(msg));
      } catch {
        /* ignore */
      }
    }
  }

  // ----- follower -----------------------------------------------------------

  private attachFollower(sock: net.Socket): void {
    this.role = 'follower';
    this.client = sock;
    const framer = new LineFramer<ServerMessage>((m) => this.onServerMessage(m));
    sock.on('data', (chunk) => framer.feed(chunk));
    sock.on('close', () => this.onBackendLost());
    sock.on('error', () => {
      /* 'close' drives re-election */
    });
    this.h.log?.('following shared backend');
    this.h.onRole?.('follower');
  }

  private onServerMessage(m: ServerMessage): void {
    if (m.type === 'reset') {
      this.ring.clear();
      return;
    }
    if (m.type === 'hello') {
      this.ring.clear();
      for (const p of m.history) {
        this.ring.push(p);
      }
      this.lastSnapshot = m.snapshot;
      this.h.onUpdate(m.snapshot, this.ring.all());
      return;
    }
    // tick
    if (m.point) {
      this.ring.push(m.point);
    }
    this.lastSnapshot = m.snapshot;
    this.h.onUpdate(m.snapshot, this.ring.all());
  }

  /** Backend went away: try to become the new one. */
  private onBackendLost(): void {
    if (this.disposed || this.role !== 'follower') {
      return;
    }
    this.role = undefined;
    this.client = undefined;
    this.h.log?.('backend lost, re-electing');
    this.after(500, () => this.elect());
  }
}
