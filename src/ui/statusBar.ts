import * as vscode from 'vscode';
import { Snapshot } from '../core/types';
import { AcceleratorStatus, meanUtil, maxTemp } from '../accelerators/types';
import { bytes, one, pct, rate } from './format';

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
    switch (kind) {
      case 'cpu':
        return {
          text: `$(cpu) ${pct(s.cpu.usage)}`,
          tooltip: `CPU ${pct(s.cpu.usage)} · load ${s.cpu.load.map((l) => one(l)).join(' / ')} · ${s.cpu.cores} cores`,
        };
      case 'memory': {
        const p = s.memory.total > 0 ? (s.memory.used / s.memory.total) * 100 : 0;
        return {
          text: `$(database) ${pct(p)}`,
          tooltip: `Memory ${bytes(s.memory.used)} / ${bytes(s.memory.total)} · swap ${bytes(s.memory.swapUsed)}`,
        };
      }
      case 'npu':
        return this.renderAccel(s.accelerators.find((a) => a.kind === 'npu'), 'NPU');
      case 'gpu':
        return this.renderAccel(s.accelerators.find((a) => a.kind === 'gpu'), 'GPU');
      case 'temp': {
        const all = s.accelerators.filter((a) => a.available).flatMap((a) => a.cards);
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
      case 'disk':
        return {
          text: `$(discard) ${rate(s.disk.readRate)} / ${rate(s.disk.writeRate)}`,
          tooltip: `Disk read ${rate(s.disk.readRate)} write ${rate(s.disk.writeRate)}`,
        };
      default:
        return null;
    }
  }

  private renderAccel(a: AcceleratorStatus | undefined, tag: string): { text: string; tooltip?: string } | null {
    if (!a || !a.available || a.cards.length === 0) {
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

export function label(kind: ItemKind): string {
  return LABEL[kind];
}
