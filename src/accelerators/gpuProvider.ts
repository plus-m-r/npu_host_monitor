import { NVIDIA_DEFAULT_FIELDS, nvidiaArgs, parseNvidiaCsv } from '../gpu/parser';
import { nvidiaQueryFields } from '../columns';
import { AcceleratorCard, AcceleratorStatus } from './types';
import { SmiProvider } from './smiProvider';

/**
 * NVIDIA GPU strategy: `nvidia-smi --query-gpu ... --format=csv,noheader,nounits`.
 * The queried field set is derived from the enabled columns, so turning a column
 * off genuinely stops nvidia-smi from being asked to compute it.
 */
export class NvidiaProvider extends SmiProvider {
  readonly kind: AcceleratorStatus['kind'] = 'gpu';
  readonly label = 'NVIDIA GPU';

  private fields(): readonly string[] {
    return this.opts.columns ? nvidiaQueryFields(this.opts.columns) : NVIDIA_DEFAULT_FIELDS;
  }

  protected args(): string[] {
    return nvidiaArgs(this.fields());
  }

  protected parse(stdout: string): AcceleratorCard[] {
    return parseNvidiaCsv(stdout, this.fields());
  }
}
