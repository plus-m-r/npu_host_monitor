import { readText, pathExists } from './asyncfs';
import { NetInterface } from '../core/types';

const PROC_NET_DEV = '/proc/net/dev';

/** Names that are never physical traffic (their bytes already pass a real NIC). */
const VIRTUAL_PREFIXES = [
  'lo', 'veth', 'docker', 'br-', 'virbr', 'tap', 'tun', 'wg', 'kube',
  'flannel', 'cni', 'cali', 'lxc', 'bond', 'dummy', 'ifb', 'ppp', 'zt',
];

// bond0 aggregates physical slaves; count it but not its slaves to avoid double
// adding. Keep it simple: treat a master as physical, slaves as non-physical.
export async function isPhysical(name: string): Promise<boolean> {
  for (const p of VIRTUAL_PREFIXES) {
    if (p === 'bond' && /^bond\d+$/.test(name)) {
      return true; // a bond IS the physical-ish aggregate
    }
    if (p === 'lo' && name === 'lo') {
      return false;
    }
    if (name.startsWith(p) && p !== 'bond') {
      return false;
    }
  }
  // An enslaved interface reports master: in /sys/class/net/<if>/master
  return !(await pathExists(`/sys/class/net/${name}/master`));
}

export interface NetRawEntry {
  name: string;
  rxBytes: number;
  txBytes: number;
}

/** name -> cumulative counters. */
export async function readNetRaw(): Promise<Map<string, NetRawEntry>> {
  const result = new Map<string, NetRawEntry>();
  const text = await readText(PROC_NET_DEV);
  if (text === null) {
    return result;
  }
  for (const line of text.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) {
      continue; // header lines
    }
    const name = line.slice(0, idx).trim();
    const cols = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (!name || cols.length < 9) {
      continue;
    }
    const rxBytes = cols[0];
    const txBytes = cols[8];
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) {
      continue;
    }
    result.set(name, { name, rxBytes, txBytes });
  }
  return result;
}

export async function computeNet(prev: Map<string, NetRawEntry> | null, cur: Map<string, NetRawEntry>, dtSec: number): Promise<NetInterface[]> {
  const names = Array.from(cur.keys());
  // Detect enslaved interfaces concurrently: one /sys stat per interface, but a
  // host rarely has more than a handful so a bounded fan-out is enough.
  const physical = await Promise.all(names.map((n) => isPhysical(n)));
  const out: NetInterface[] = [];
  names.forEach((name, i) => {
    const c = cur.get(name)!;
    const iface: NetInterface = {
      name,
      rxBytes: c.rxBytes,
      txBytes: c.txBytes,
      rxRate: 0,
      txRate: 0,
      physical: physical[i],
    };
    const p = prev?.get(name);
    if (p && dtSec > 0) {
      iface.rxRate = Math.max(0, (c.rxBytes - p.rxBytes) / dtSec);
      iface.txRate = Math.max(0, (c.txBytes - p.txBytes) / dtSec);
    }
    out.push(iface);
  });
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
