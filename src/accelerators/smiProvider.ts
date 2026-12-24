import { execFile } from 'child_process';
import { AcceleratorCard, AcceleratorProvider, AcceleratorStatus } from './types';

export interface SmiProviderOptions {
  /** Executable name or absolute path. */
  command: string;
  /** Hard timeout per invocation, ms. */
  timeoutMs: number;
  /**
   * Enabled accelerator column ids. A provider whose CLI supports field
   * selection (nvidia-smi) uses this to request only what is displayed; one
   * that reads a fixed table (npu-smi) ignores it. Empty/undefined = defaults.
   */
  columns?: string[];
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Run a command; ENOENT is surfaced as stderr === 'ENOENT'. */
function run(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ ok: false, stdout: '', stderr: 'ENOENT' });
        return;
      }
      // Some tools return non-zero yet still print a usable table.
      resolve({ ok: !err || !!stdout, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/**
 * Design pattern: Template Method.
 *
 * The algorithm (probe -> run -> parse -> degrade) is fixed here. Subclasses
 * only supply the CLI arguments and the parser, so vendor differences stay in
 * one small place. Binary-missing is cached so we stop spawning every tick.
 */
export abstract class SmiProvider implements AcceleratorProvider {
  abstract readonly kind: AcceleratorStatus['kind'];
  abstract readonly label: string;

  private missing = false;
  private missingReason?: string;

  constructor(protected readonly opts: SmiProviderOptions) {}

  /** CLI arguments for the query, e.g. ['info'] or ['--query-gpu=...']. */
  protected abstract args(): string[];
  /** Turn stdout into cards; throw on unexpected output. */
  protected abstract parse(stdout: string): AcceleratorCard[];

  async collect(): Promise<AcceleratorStatus> {
    if (this.missing) {
      return this.unavailable(this.missingReason || `${this.opts.command} not found`);
    }
    const res = await run(this.opts.command, this.args(), this.opts.timeoutMs);
    if (!res.ok) {
      if (res.stderr === 'ENOENT') {
        this.missing = true;
        this.missingReason = `${this.opts.command} not found`;
        return this.unavailable(this.missingReason);
      }
      return this.unavailable(`${this.label} query failed`);
    }

    let cards: AcceleratorCard[];
    try {
      cards = this.parse(res.stdout);
    } catch {
      return this.unavailable(`failed to parse ${this.opts.command} output`);
    }
    if (cards.length === 0) {
      return { kind: this.kind, label: this.label, available: false, reason: `No ${this.label} device reported`, cards: [] };
    }
    return { kind: this.kind, label: this.label, available: true, cards };
  }

  private unavailable(reason: string): AcceleratorStatus {
    return { kind: this.kind, label: this.label, available: false, reason, cards: [] };
  }
}
