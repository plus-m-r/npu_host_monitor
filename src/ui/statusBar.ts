import * as vscode from 'vscode';
import { Snapshot } from '../core/types';
import { AcceleratorStatus, hasDevices, meanUtil, maxTemp } from '../accelerators/types';
import { bytesSmart, one, pct, pct1, rate } from './format';

export type ItemKind = 'npu' | 'gpu' | 'cpu' | 'memory' | 'temp' | 'net' | 'disk';

interface Entry {
  kind: ItemKind;
  bar: vscode.StatusBarItem;
}

const LABEL: Record<ItemKind, string> = {
  npu: 'NPU',
  gpu: 'GPU',
  cpu: 'CPU',
  memory: 'MEM',
  temp: 'TEMP',
  net: 'NET',
  disk: 'DISK',
};

/**
 * Renders one VS Code status bar item per configured metric and keeps them in
 * the configured order. Every item opens the panel on click.
 */
export class StatusBar {
  private entries: Entry[] = [];

  constructor() {}

  applyConfig(items: ItemKind[], alignLeft: boolean): void {
    // StatusBarItem.alignment/priority are read-only after creation, so rebuild
    // the whole set whenever the configuration changes. This keeps ordering
    // correct with no leftover items.
    for (const e of this.entries) {
      e.bar.dispose();
    }
    this.entries = [];

    const base = alignLeft ? vscode.StatusBarAlignment.Left : vscode.StatusBarAlignment.Right;
    this.entries = items.map((kind, i) => {
      const bar = vscode.window.createStatusBarItem(base, 100 - i);
      bar.command = 'npuMonitor.open';
      bar.tooltip = LABEL[kind];
      bar.show();
      return { kind, bar };
    });
  }

  update(s: Snapshot): void {
    for (const e of this.entries) {
      const rendered = this.render(e.kind, s);
      if (!rendered) {
        e.bar.hide();
        continue;
      }
      e.bar.show();
      e.bar.text = rendered.text;
      e.bar.tooltip = new vscode.MarkdownString(rendered.tooltip ?? rendered.text);
    }
  }

  private render(kind: ItemKind, s: Snapshot): { text: string; tooltip?: string } | null {
    // A container number is not a host number: mark the item, or the reader has
    // no way to know the percentage is of a cgroup budget.
    const confined = Boolean(s.scope?.confined);
    const mark = confined ? '$(container) ' : '';
    const scopeNote = s.scope ? `scope: ${s.scope.detail}` : '';
    switch (kind) {
      case 'cpu':
        return {
          text: `${mark}$(cpu) ${pct(s.cpu.usage)}`,
          tooltip: `CPU ${pct(s.cpu.usage)} of ${coreCount(s.cpu.cores)} cores · load ${s.cpu.load.map((l) => one(l)).join(' / ')} (host)\n${scopeNote}`,
        };
      case 'memory': {
        const p = s.memory.total > 0 ? (s.memory.used / s.memory.total) * 100 : 0;
        return {
          // One decimal on the percent: a rounded integer barely moves on an
          // idle host and reads as a stalled sensor.
          text: `${mark}$(database) ${pct1(p)}`,
          tooltip: `Memory ${bytesSmart(s.memory.used)} / ${bytesSmart(s.memory.total)} (${pct1(p)}) · cache ${bytesSmart(s.memory.cache)} · buffers ${bytesSmart(s.memory.buffers)} · free ${bytesSmart(s.memory.free)} · swap ${bytesSmart(s.memory.swapUsed)} / ${bytesSmart(s.memory.swapTotal)}\n${scopeNote}`,
        };
      }
      case 'npu':
        return this.renderAccel(s.accelerators.find((a) => a.kind === 'npu'), 'NPU');
      case 'gpu':
        return this.renderAccel(s.accelerators.find((a) => a.kind === 'gpu'), 'GPU');
      case 'temp': {
        const all = s.accelerators.filter(hasDevices).flatMap((a) => a.cards);
        const t = maxTemp(all);
        if (t < 0) {
          return null;
        }
        return { text: `$(device-vm) ${t}°C`, tooltip: `Highest accelerator temperature: ${t}°C` };
      }
      case 'net':
        return {
          text: `$(arrow-down) ${rate(s.net.rxRate)} $(arrow-up) ${rate(s.net.txRate)}`,
          tooltip: `Network ↓ ${rate(s.net.rxRate)} ↑ ${rate(s.net.txRate)}`,
        };
      case 'disk': {
        const unknown = s.disk.readRate === null || s.disk.writeRate === null;
        return {
          text: `${mark}$(discard) ${rate(s.disk.readRate)} / ${rate(s.disk.writeRate)}`,
          tooltip: unknown
            ? `Disk i/o is not accounted for this cgroup, so nothing is shown\n${scopeNote}`
            : `Disk read ${rate(s.disk.readRate)} write ${rate(s.disk.writeRate)}${s.scope?.confined ? ' (cgroup accounted)' : ''}\n${scopeNote}`,
        };
      }
      default:
        return null;
    }
  }

  private renderAccel(a: AcceleratorStatus | undefined, tag: string): { text: string; tooltip?: string } | null {
    // One rule everywhere: no device reported \u2192 the item is hidden entirely,
    // never shown as "not found".
    if (!hasDevices(a)) {
      return null;
    }
    const mean = meanUtil(a.cards);
    return {
      text: `$(cpu) ${tag} ${mean < 0 ? '—' : pct(mean)}`,
      tooltip: a.cards.map((c) => `${tag}${c.id} ${c.name ?? ''} ${c.utilPct !== undefined ? pct(c.utilPct) : '—'}`).join('\n'),
    };
  }

  dispose(): void {
    for (const e of this.entries) {
      e.bar.dispose();
    }
    this.entries = [];
  }
}

/** A CPU quota is fractional (0.75 cores); do not round it away. */
function coreCount(n: number): string {
  return n < 10 ? String(Math.round(n * 100) / 100) : String(Math.round(n));
}

export function label(kind: ItemKind): string {
  return LABEL[kind];
}
