import * as vscode from 'vscode';
import { Sampler } from './core/sampler';
import { Snapshot } from './core/types';
import { ItemKind, StatusBar } from './ui/statusBar';
import { MonitorPanel } from './ui/panelView';

const NS = 'npuMonitor';

interface Settings {
  refreshInterval: number;
  items: ItemKind[];
  alignLeft: boolean;
  historyPoints: number;
  npuEnabled: boolean;
  npuCommand: string;
  gpuEnabled: boolean;
  gpuCommand: string;
}

function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration(NS);
  const items = (c.get<string[]>('statusBar.items') || []).filter(
    (i): i is ItemKind => ['npu', 'gpu', 'cpu', 'memory', 'temp', 'net', 'disk'].includes(i),
  );
  return {
    refreshInterval: clamp(c.get<number>('refreshInterval', 2), 0.5, 60),
    items,
    alignLeft: c.get<string>('statusBar.alignment', 'right') === 'left',
    historyPoints: clampInt(c.get<number>('history.points', 180), 0, 100000),
    npuEnabled: c.get<boolean>('npu.enabled', true),
    npuCommand: c.get<string>('npu.command', 'npu-smi') || 'npu-smi',
    gpuEnabled: c.get<boolean>('gpu.enabled', true),
    gpuCommand: c.get<string>('gpu.command', 'nvidia-smi') || 'nvidia-smi',
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
}
function clampInt(v: number, lo: number, hi: number): number {
  return Math.round(clamp(v, lo, hi));
}

let sampler: Sampler | undefined;
let statusBar: StatusBar | undefined;
let panel: MonitorPanel | undefined;
let lastSnapshot: Snapshot | undefined;
let output: vscode.OutputChannel | undefined;
let verbose = false;

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Host Monitor');
  panel = new MonitorPanel(context);
  statusBar = new StatusBar();

  let s = readSettings();
  statusBar.applyConfig(s.items, s.alignLeft);
  startSampler(s);

  context.subscriptions.push(
    output,
    { dispose: () => sampler?.stop() },
    { dispose: () => statusBar?.dispose() },
    { dispose: () => panel?.dispose() },
    vscode.commands.registerCommand(`${NS}.open`, () => panel?.open()),
    vscode.commands.registerCommand(`${NS}.refresh`, async () => {
      await sampler?.refreshNow();
      if (lastSnapshot) {
        push(lastSnapshot);
      }
    }),
    vscode.commands.registerCommand(`${NS}.setOutputLevel`, () => {
      verbose = !verbose;
      void vscode.window.showInformationMessage(`Host Monitor verbose log ${verbose ? 'on' : 'off'}`);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(NS)) {
        return;
      }
      const next = readSettings();
      const needsRestart =
        next.refreshInterval !== s.refreshInterval ||
        next.historyPoints !== s.historyPoints ||
        next.npuEnabled !== s.npuEnabled ||
        next.npuCommand !== s.npuCommand ||
        next.gpuEnabled !== s.gpuEnabled ||
        next.gpuCommand !== s.gpuCommand;
      s = next;
      statusBar?.applyConfig(s.items, s.alignLeft);
      if (needsRestart) {
        sampler?.stop();
        startSampler(s);
      }
    }),
  );

  // Paint the current status bar immediately from the freshest snapshot.
  if (lastSnapshot) {
    push(lastSnapshot);
  }
}

function startSampler(s: Settings): void {
  sampler = new Sampler(
    {
      refreshIntervalSec: s.refreshInterval,
      historyPoints: s.historyPoints,
      npuEnabled: s.npuEnabled,
      npuCommand: s.npuCommand,
      gpuEnabled: s.gpuEnabled,
      gpuCommand: s.gpuCommand,
    },
    (snap) => {
      lastSnapshot = snap;
      push(snap);
    },
  );
  sampler.start();
}

function push(snap: Snapshot): void {
  try {
    statusBar?.update(snap);
    panel?.update({ snapshot: snap, history: sampler?.history.all() ?? [] });
    if (verbose && output) {
      const acc = snap.accelerators.map((a) => `${a.kind}=${a.available ? `${a.cards.length} cards` : 'n/a'}`).join(' ');
      output.appendLine(`cpu=${snap.cpu.usage.toFixed(0)}% mem=${snap.memory.used} ${acc}`);
    }
  } catch (err) {
    output?.appendLine(`render error: ${String(err)}`);
  }
}

export function deactivate(): void {
  sampler?.stop();
}
