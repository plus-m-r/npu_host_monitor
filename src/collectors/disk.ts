import { readText } from './asyncfs';
import { DiskDevice } from '../core/types';

const PROC_DISKSTATS = '/proc/diskstats';
const SECTOR = 512;

/** Whole physical/virtual disks only — partitions and loop/ram devices are skipped. */
function isWholeDisk(name: string): boolean {
  if (/^(loop|ram|dm-|sr|fd)/.test(name)) {
    return false;
  }
  if (/^nvme\d+n\d+$/.test(name)) {
    return true;
  }
  if (/^mmcblk\d+$/.test(name)) {
    return true;
  }
  // sda, vda, xvda, hda ... partitions have a trailing digit (sda1).
  if (/^(sd|x?vd|hd)[a-z]+$/.test(name)) {
    return true;
  }
  return false;
}

export interface DiskRawEntry {
  name: string;
  readBytes: number;
  writtenBytes: number;
}

export async function readDiskRaw(): Promise<Map<string, DiskRawEntry>> {
  const result = new Map<string, DiskRawEntry>();
  const text = await readText(PROC_DISKSTATS);
  if (text === null) {
    return result;
  }
  for (const line of text.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t.length < 10) {
      continue;
    }
    const name = t[2];
    if (!isWholeDisk(name)) {
      continue;
    }
    const sectorsRead = Number(t[5]);
    const sectorsWritten = Number(t[9]);
    if (!Number.isFinite(sectorsRead) || !Number.isFinite(sectorsWritten)) {
      continue;
    }
    result.set(name, {
      name,
      readBytes: sectorsRead * SECTOR,
      writtenBytes: sectorsWritten * SECTOR,
    });
  }
  return result;
}

export function computeDisk(prev: Map<string, DiskRawEntry> | null, cur: Map<string, DiskRawEntry>, dtSec: number): DiskDevice[] {
  const out: DiskDevice[] = [];
  for (const [name, c] of cur) {
    const dev: DiskDevice = { name, readBytes: c.readBytes, writtenBytes: c.writtenBytes, readRate: 0, writeRate: 0 };
    const p = prev?.get(name);
    if (p && dtSec > 0) {
      dev.readRate = Math.max(0, (c.readBytes - p.readBytes) / dtSec);
      dev.writeRate = Math.max(0, (c.writtenBytes - p.writtenBytes) / dtSec);
    }
    out.push(dev);
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
