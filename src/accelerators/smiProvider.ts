import { execFile } from 'child_process';
import { AcceleratorCard, AcceleratorProvider, AcceleratorStatus } from './types';
import { noSampleSource, SampleSource } from '../core/sampleSource';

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
  /**
   * Another window's answer for this exact query, if there is a fresh one.
   * Injected, because a provider has no business knowing how the output
   * travelled; the default is the Null Object, i.e. always run the CLI here.
   */
  source?: SampleSource;
}

export interface RunResult {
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
 * The algorithm (probe -> reuse -> run -> parse -> degrade) is fixed here.
 * Subclasses only supply the CLI arguments, the parser and at most the process
 * spawn itself, so vendor differences stay in one small place. Binary-missing is
 * cached so we stop spawning every tick, and the output of a successful query
 * goes through the injected {@link SampleSource} so the other windows on this
 * machine do not fork a second copy of it (see core/sampleSource.ts for why that
 * is a shared file and not a shared process).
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
  /** Spawn hook, separate so a test can count queries without spawning anything. */
  protected exec(args: string[]): Promise<RunResult> {
    return run(this.opts.command, args, this.opts.timeoutMs);
  }

  async collect(): Promise<AcceleratorStatus> {
    if (this.missing) {
      return this.unavailable(this.missingReason || `${this.opts.command} not found`);
    }
    const source = this.opts.source ?? noSampleSource;
    const args = this.args();
    const key = this.queryKey(args);
    // Another window on this machine may already have run exactly this query.
    const shared = await source.reuse<string>(key);
    if (shared !== null) {
      return this.read(shared.value);
    }

    const res = await this.exec(args);
    if (!res.ok) {
      if (res.stderr === 'ENOENT') {
        this.missing = true;
        this.missingReason = `${this.opts.command} not found`;
        return this.unavailable(this.missingReason);
      }
      return this.unavailable(`${this.label} query failed`);
    }

    const status = this.read(res.stdout);
    // Publish only a reading we would actually display, so a half-broken tool
    // cannot spread its breakage to the other windows.
    if (status.available) {
      await source.publish(key, res.stdout);
    }
    return status;
  }

  /** CLI output -> cards, degrading to "no device" on anything unexpected. */
  private read(stdout: string): AcceleratorStatus {
    let cards: AcceleratorCard[];
    try {
      cards = this.parse(stdout);
    } catch {
      return this.unavailable(`failed to parse ${this.opts.command} output`);
    }
    if (cards.length === 0) {
      return { kind: this.kind, label: this.label, available: false, reason: `No ${this.label} device reported`, cards: [] };
    }
    return { kind: this.kind, label: this.label, available: true, cards };
  }

  /** A different command line is a different question, so it gets its own slot. */
  private queryKey(args: string[]): string {
    return `cli-${this.kind}:${[this.opts.command, ...args].join('\u0000')}`;
  }

  private unavailable(reason: string): AcceleratorStatus {
    return { kind: this.kind, label: this.label, available: false, reason, cards: [] };
  }
}
