import { parseInfo } from '../npu/parser';
import { NpuCard } from '../core/types';
import { AcceleratorCard, AcceleratorStatus } from './types';
import { SmiProvider } from './smiProvider';

function toCard(c: NpuCard): AcceleratorCard {
  // Prefer HBM as the reported memory; fall back to system Memory-Usage. Keep
  // both the raw HBM and the system Memory-Usage so the panel can show either
  // as its own column, and expose AICore separately from the generic util.
  const memTotal = c.hbmTotal ?? c.memTotal;
  const memUsed = c.hbmUsed ?? c.memUsed;
  return {
    kind: 'npu',
    id: c.id,
    name: c.name,
    health: c.health,
    utilPct: c.aiCorePct,
    aiCorePct: c.aiCorePct,
    memUsed,
    memTotal,
    hbmUsed: c.hbmUsed,
    hbmTotal: c.hbmTotal,
    sysMemUsed: c.memUsed,
    sysMemTotal: c.memTotal,
    powerW: c.powerW,
    tempC: c.tempC,
    busId: c.busId,
  };
}

/** Ascend NPU strategy: `npu-smi info` + the version-tolerant table parser. */
export class AscendProvider extends SmiProvider {
  readonly kind: AcceleratorStatus['kind'] = 'npu';
  readonly label = 'Ascend NPU';

  protected args(): string[] {
    return ['info'];
  }

  protected parse(stdout: string): AcceleratorCard[] {
    return parseInfo(stdout).map(toCard);
  }
}
