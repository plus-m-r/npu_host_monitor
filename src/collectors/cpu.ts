import * as fs from 'fs';

const PROC_STAT = '/proc/stat';
const PROC_LOADAVG = '/proc/loadavg';

export interface CpuLine {
  /** "cpu" for the aggregate, or "cpu0", "cpu1", ... */
  id: string;
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
}

export interface CpuRaw {
  aggregate: CpuLine | null;
  cores: CpuLine[];
  load: [number, number, number];
}

/** Fields after the label, in HZ ticks, per the /proc/stat man page. */
function parseLine(line: string): CpuLine | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 5 || !parts[0].startsWith('cpu')) {
    return null;
  }
  const nums = parts.slice(1).map((n) => Number(n) || 0);
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums;
  return { id: parts[0], user, nice, system, idle, iowait, irq, softirq, steal };
}

export function readCpuRaw(): CpuRaw {
  let aggregate: CpuLine | null = null;
  const cores: CpuLine[] = [];
  let load: [number, number, number] = [0, 0, 0];

  try {
    const stat = fs.readFileSync(PROC_STAT, 'utf8');
    for (const line of stat.split('\n')) {
      const parsed = parseLine(line);
      if (!parsed) {
        continue;
      }
      if (parsed.id === 'cpu') {
        aggregate = parsed;
      } else if (/^cpu\d+$/.test(parsed.id)) {
        cores.push(parsed);
      }
    }
  } catch {
    /* /proc unavailable */
  }

  try {
    const la = fs.readFileSync(PROC_LOADAVG, 'utf8').trim().split(/\s+/);
    load = [Number(la[0]) || 0, Number(la[1]) || 0, Number(la[2]) || 0];
  } catch {
    /* ignore */
  }

  return { aggregate, cores, load };
}

function busyIdle(l: CpuLine): { busy: number; idle: number } {
  const idle = l.idle + l.iowait;
  const busy = l.user + l.nice + l.system + l.irq + l.softirq + l.steal;
  return { busy, idle };
}

/** Utilisation (%) of a cpu between two samples; 0 when no time elapsed. */
export function cpuUsagePct(prev: CpuLine, cur: CpuLine): number {
  const a = busyIdle(prev);
  const b = busyIdle(cur);
  const busy = b.busy - a.busy;
  const total = busy + (b.idle - a.idle);
  if (total <= 0) {
    return 0;
  }
  return (busy / total) * 100;
}

export function indexById(lines: CpuLine[]): Map<string, CpuLine> {
  const m = new Map<string, CpuLine>();
  for (const l of lines) {
    m.set(l.id, l);
  }
  return m;
}
