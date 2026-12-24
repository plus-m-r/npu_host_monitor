import { NVIDIA_ARGS, parseNvidiaCsv } from '../gpu/parser';
import { AcceleratorCard, AcceleratorStatus } from './types';
import { SmiProvider } from './smiProvider';

/** NVIDIA GPU strategy: `nvidia-smi --query-gpu ... --format=csv,noheader,nounits`. */
export class NvidiaProvider extends SmiProvider {
  readonly kind: AcceleratorStatus['kind'] = 'gpu';
  readonly label = 'NVIDIA GPU';

  protected args(): string[] {
    return NVIDIA_ARGS;
  }

  protected parse(stdout: string): AcceleratorCard[] {
    return parseNvidiaCsv(stdout);
  }
}
