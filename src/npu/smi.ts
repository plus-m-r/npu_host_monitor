import { execFile } from 'child_process';
import { NpuCard, NpuStatus } from '../core/types';
import { available, parseInfo, unavailable } from './parser';

export interface SmiOptions {
  /** Executable name or absolute path. */
  command: string;
  /** Hard timeout per invocation, ms. */
  timeoutMs: number;
}

/** Run a command and resolve with stdout, rejecting on error/timeout is captured. */
function run(command: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ ok: false, stdout: '', stderr: 'ENOENT' });
        return;
      }
      // npu-smi sometimes returns non-zero yet prints a usable table.
      resolve({ ok: !err || !!stdout, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

export class NpuSmi {
  /** Remember whether the binary was missing so we stop spawning it every tick. */
  private missing = false;
  private reason?: string;

  constructor(private readonly opts: SmiOptions) {}

  async collect(): Promise<NpuStatus> {
    if (this.missing) {
      return unavailable(this.reason || 'npu-smi not found');
    }
    const res = await run(this.opts.command, ['info'], this.opts.timeoutMs);
    if (!res.ok) {
      if (res.stderr === 'ENOENT') {
        this.missing = true;
        this.reason = `npu-smi not found (${this.opts.command})`;
        return unavailable(this.reason);
      }
      return unavailable('npu-smi info failed');
    }

    let cards: NpuCard[];
    try {
      cards = parseInfo(res.stdout);
    } catch {
      return unavailable('failed to parse npu-smi output');
    }
    if (cards.length === 0) {
      // The command exists but reports nothing usable (no driver / no device).
      return { available: false, reason: 'No Ascend device reported by npu-smi', cards: [] };
    }
    return available(cards);
  }
}
