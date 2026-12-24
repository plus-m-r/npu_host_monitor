import * as vscode from 'vscode';
import { Snapshot } from '../core/types';
import { meanAiCore } from '../npu/parser';
import { bytes, one, pct, rate } from './format';

export type ItemKind = 'npu' | 'cpu' | 'memory' | 'temp' | 'net' | 'disk';

interface Entry {
  kind: ItemKind;
  bar: vscode.StatusBarItem;
}

const LABEL: Record<ItemKind, string> = {
  npu: 'NPU',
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
      case 'npu': {
        if (!s.npu.available || s.npu.cards.length === 0) {
          return null;
        }
        const mean = meanAiCore(s.npu.cards);
        return {
          text: `$(cpu) NPU ${mean < 0 ? '—' : pct(mean)}`,
          tooltip: s.npu.cards.map((c) => `NPU${c.id} ${c.name ?? ''} ${c.aiCorePct !== undefined ? pct(c.aiCorePct) : '—'}`).join('\n'),
        };
      }
      case 'temp': {
        const temps = s.npu.cards.map((c) => c.tempC).filter((t): t is number => typeof t === 'number');
        if (temps.length === 0) {
          return null;
        }
        const max = Math.max(...temps);
        return { text: `$(device-vm) ${max}°C`, tooltip: `Highest NPU temperature: ${max}°C` };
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
