import { NpuCard, NpuStatus } from '../core/types';

const HEALTH = new Set(['OK', 'Critical', 'Warning']);
const BUS_ID = /[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.\d/;
const FRACTION = /(\d+)\s*\/\s*(\d+)/g;
const MB = 1024 * 1024;

/** Split a `| a | b | c |` row into trimmed cells (outer bars dropped). */
function cells(row: string): string[] {
  return row.split('|').map((c) => c.trim()).filter((c, i, a) => !(c === '' && (i === 0 || i === a.length - 1)));
}

function isDataRow(row: string): boolean {
  return row.trim().startsWith('|') && !/^\|[-=+ ]*\|?$/.test(row.trim());
}

function firstNumber(s: string): number | undefined {
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : undefined;
}

function fractions(s: string): Array<{ used: number; total: number }> {
  const out: Array<{ used: number; total: number }> = [];
  FRACTION.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FRACTION.exec(s)) !== null) {
    out.push({ used: Number(m[1]), total: Number(m[2]) });
  }
  return out;
}

/**
 * Parse the output of `npu-smi info`.
 *
 * Design notes (grounded in real device output, which varies by generation):
 *  - A device is described by TWO consecutive rows:
 *      top:    | <id> <name> | <health> | <power> <temp> [hugepages] |
 *      bottom: | <chip> | <bus-id> | <aicore> <memUsed>/<memTotal> <hbmUsed>/<hbmTotal> |
 *  - We anchor on rows that carry a valid Health cell (OK/Critical/Warning) AND an
 *    integer first token. This skips header rows ("NPU Name", "Health", ...) and the
 *    process table, so a `grep HBM-Usage` style bug can never pick the header.
 *  - Missing columns become undefined instead of throwing.
 */
export function parseInfo(text: string): NpuCard[] {
  const lines = text.split(/\r?\n/);
  const cards: NpuCard[] = [];

  for (let i = 0; i < lines.length; i++) {
    const top = lines[i];
    if (!isDataRow(top)) {
      continue;
    }
    const topCells = cells(top);
    const healthIdx = topCells.findIndex((c) => HEALTH.has(c));
    if (healthIdx <= 0) {
      continue; // not a device row (header/process/no-health)
    }
    const idMatch = /^(\d+)\b/.exec(topCells[0]);
    if (!idMatch) {
      continue;
    }

    const card: NpuCard = { id: Number(idMatch[1]), health: topCells[healthIdx] };
    const nameRest = topCells[0].slice(idMatch[0].length).trim();
    if (nameRest && !/^\d+$/.test(nameRest)) {
      card.name = nameRest;
    }
    // Power/temp live in cells after health; gather their text.
    const afterHealth = topCells.slice(healthIdx + 1).join(' ');
    const cleaned = afterHealth.replace(FRACTION, ' '); // drop hugepages "a / b"
    FRACTION.lastIndex = 0;
    const nums = (cleaned.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    if (nums.length >= 1) {
      card.powerW = nums[0];
    }
    if (nums.length >= 2) {
      card.tempC = nums[1];
    }

    // Companion bottom row, if it is a data row and not another device.
    const bottom = i + 1 < lines.length ? lines[i + 1] : '';
    if (isDataRow(bottom)) {
      const bottomCells = cells(bottom);
      const bus = BUS_ID.exec(bottom);
      if (bus) {
        card.busId = bus[0];
      }
      const metricsCell = bottomCells[bottomCells.length - 1] || '';
      const fr = fractions(metricsCell);
      if (fr.length >= 2) {
        card.memUsed = fr[0].used * MB;
        card.memTotal = fr[0].total * MB;
        card.hbmUsed = fr[1].used * MB;
        card.hbmTotal = fr[1].total * MB;
      } else if (fr.length === 1) {
        card.hbmUsed = fr[0].used * MB;
        card.hbmTotal = fr[0].total * MB;
      }
      // AICore is the leading integer of the metrics cell (before any fraction).
      const beforeFraction = metricsCell.replace(FRACTION, ' ').trim();
      FRACTION.lastIndex = 0;
      const aicore = firstNumber(beforeFraction);
      if (aicore !== undefined) {
        card.aiCorePct = aicore;
      }
    }

    cards.push(card);
    i++; // consume the companion row
  }

  return cards;
}

/** Mean AICore utilisation across healthy cards, or -1 when none. */
export function meanAiCore(cards: NpuCard[]): number {
  const vals = cards.map((c) => c.aiCorePct).filter((v): v is number => typeof v === 'number');
  if (vals.length === 0) {
    return -1;
  }
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export function unavailable(reason: string): NpuStatus {
  return { available: false, reason, cards: [] };
}

export function available(cards: NpuCard[]): NpuStatus {
  return { available: cards.length > 0, cards, reason: cards.length === 0 ? 'No Ascend device found' : undefined };
}
