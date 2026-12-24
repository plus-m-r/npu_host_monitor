import * as vscode from 'vscode';
import { HistoryPoint, Snapshot } from './core/types';
import { SamplerOptions } from './core/sampler';
import { ItemKind, StatusBar } from './ui/statusBar';
import { MonitorPanel, PanelRequest } from './ui/panelView';
import { bytes } from './ui/format';
import { MonitorRole, MonitorService, monitorSocketPath } from './ipc/service';

const NS = 'npuMonitor';
const LAYOUT_KEY = 'layout';

interface Settings {
  refreshInterval: number;
  items: ItemKind[];
  alignLeft: boolean;
  historyPoints: number;
  npuEnabled: boolean;
  npuCommand: string;
  gpuEnabled: boolean;
  gpuCommand: string;
  shareBackend: boolean;
  processTop: number;
  logProcesses: boolean;
  memoryScale: 'auto' | 'total';
  scopeMode: 'auto' | 'host' | 'container';
  chartHeight: number;
}

/** Per-window card layout, kept in workspaceState so it never leaks to other windows. */
interface Layout {
  hidden: string[];
  order: string[];
  /** Card id -> stretched chart height in px, written by the drag strips. */
  charts: Record<string, number>;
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
    shareBackend: c.get<boolean>('shareBackend', true),
    processTop: clampInt(c.get<number>('processes.top', 8), 0, 200),
    logProcesses: c.get<boolean>('processes.log', false),
    memoryScale: c.get<string>('memory.chartScale', 'auto') === 'total' ? 'total' : 'auto',
    scopeMode: normalizeScope(c.get<string>('scope.mode', 'auto')),
    chartHeight: clampInt(c.get<number>('panel.chartHeight', 72), 24, 600),
  };
}

function normalizeScope(v: string | undefined): 'auto' | 'host' | 'container' {
  return v === 'host' || v === 'container' ? v : 'auto';
}

function toSamplerOptions(s: Settings): SamplerOptions {
  return {
    refreshIntervalSec: s.refreshInterval,
    historyPoints: s.historyPoints,
    npuEnabled: s.npuEnabled,
    npuCommand: s.npuCommand,
    gpuEnabled: s.gpuEnabled,
    gpuCommand: s.gpuCommand,
    processTop: s.processTop,
    scopeMode: s.scopeMode,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
}
function clampInt(v: number, lo: number, hi: number): number {
  return Math.round(clamp(v, lo, hi));
}

let service: MonitorService | undefined;
let statusBar: StatusBar | undefined;
let panel: MonitorPanel | undefined;
let lastSnapshot: Snapshot | undefined;
let lastHistory: HistoryPoint[] = [];
let role: MonitorRole | undefined;
let output: vscode.OutputChannel | undefined;
let verbose = false;
let settings: Settings = readSettingsSafe();
let store: vscode.Memento | undefined;
let layout: Layout = { hidden: [], order: [], charts: {} };

function readSettingsSafe(): Settings {
  try {
    return readSettings();
  } catch {
    return {
      refreshInterval: 2,
      items: [],
      alignLeft: false,
      historyPoints: 180,
      npuEnabled: true,
      npuCommand: 'npu-smi',
      gpuEnabled: true,
      gpuCommand: 'nvidia-smi',
      shareBackend: true,
      processTop: 8,
      logProcesses: false,
      memoryScale: 'auto',
      scopeMode: 'auto',
      chartHeight: 72,
    };
  }
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Host Monitor');
  store = context.workspaceState;
  layout = readLayout();
  panel = new MonitorPanel(context, onPanelRequest);
  statusBar = new StatusBar();

  settings = readSettings();
  statusBar.applyConfig(settings.items, settings.alignLeft);
  startService(settings);

  context.subscriptions.push(
    output,
    { dispose: () => service?.dispose() },
    { dispose: () => statusBar?.dispose() },
    { dispose: () => panel?.dispose() },
    vscode.commands.registerCommand(`${NS}.open`, () => {
      panel?.open();
      applyView();
    }),
    vscode.commands.registerCommand(`${NS}.refresh`, () => {
      service?.refresh();
      if (lastSnapshot) {
        push(lastSnapshot, lastHistory);
      }
    }),
    vscode.commands.registerCommand(`${NS}.printProcesses`, () => {
      if (!lastSnapshot || !lastSnapshot.processes.length) {
        void vscode.window.showInformationMessage('Host Monitor: no process samples yet.');
        return;
      }
      output?.clear();
      writeProcessTable(lastSnapshot, 'manual');
      output?.show(true);
    }),
    vscode.commands.registerCommand(`${NS}.resetLayout`, () => {
      layout = { hidden: [], order: [], charts: {} };
      persistLayout();
      applyView();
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
      // Display-only settings are per window and apply immediately.
      statusBar?.applyConfig(next.items, next.alignLeft);
      const prev = settings;
      settings = next;
      applyView();
      // Sampling settings live in the backend; restart the shared service so a
      // (possibly new) owner picks them up.
      if (samplingChanged(prev, next)) {
        restartService(next);
      }
    }),
  );
}

function readLayout(): Layout {
  const raw = store?.get<Layout>(LAYOUT_KEY);
  const charts: Record<string, number> = {};
  for (const [id, px] of Object.entries(raw?.charts ?? {})) {
    if (typeof px === 'number' && px >= 24 && px <= 600) {
      charts[id] = Math.round(px);
    }
  }
  return {
    hidden: Array.isArray(raw?.hidden) ? raw!.hidden.filter((x): x is string => typeof x === 'string') : [],
    order: Array.isArray(raw?.order) ? raw!.order.filter((x): x is string => typeof x === 'string') : [],
    charts,
  };
}

function persistLayout(): void {
  void store?.update(LAYOUT_KEY, layout);
}

/** The webview owns no state; every layout request lands here, then is echoed back. */
function onPanelRequest(r: PanelRequest): void {
  if (r.type === 'ready') {
    applyView();
    return;
  }
  if (r.type === 'toggleCard') {
    const i = layout.hidden.indexOf(r.id);
    if (i >= 0) {
      layout.hidden.splice(i, 1);
    } else {
      layout.hidden.push(r.id);
    }
  } else if (r.type === 'orderCards') {
    layout.order = r.ids;
  } else if (r.type === 'resizeChart') {
    if (r.px > 0) {
      layout.charts[r.id] = clampInt(r.px, 24, 600);
    } else {
      delete layout.charts[r.id]; // double-click restores the configured default
    }
  } else if (r.type === 'resetLayout') {
    layout = { hidden: [], order: [], charts: {} };
  }
  persistLayout();
  applyView();
}

function applyView(): void {
  panel?.setView({
    hidden: layout.hidden,
    order: layout.order,
    charts: layout.charts,
    chartHeight: settings.chartHeight,
    role,
    processRows: settings.processTop,
    memoryScale: settings.memoryScale,
  });
}

function samplingChanged(a: Settings, b: Settings): boolean {
  return (
    b.refreshInterval !== a.refreshInterval ||
    b.historyPoints !== a.historyPoints ||
    b.npuEnabled !== a.npuEnabled ||
    b.npuCommand !== a.npuCommand ||
    b.gpuEnabled !== a.gpuEnabled ||
    b.gpuCommand !== a.gpuCommand ||
    b.processTop !== a.processTop ||
    b.scopeMode !== a.scopeMode ||
    b.shareBackend !== a.shareBackend
  );
}

/**
 * Socket path: shared per user/host by default so multiple VS Code windows on
 * the same host reuse one backend; when sharing is disabled a pid-suffixed path
 * makes every window bind its own socket and thus run its own sampler.
 */
function resolveSocketPath(s: Settings): string {
  const base = monitorSocketPath();
  return s.shareBackend ? base : `${base}-${process.pid}`;
}

function startService(s: Settings): void {
  service = new MonitorService(resolveSocketPath(s), toSamplerOptions(s), {
    onUpdate: (snap, history) => {
      lastSnapshot = snap;
      lastHistory = history;
      push(snap, history);
    },
    onRole: (r) => {
      role = r;
      applyView();
      output?.appendLine(r === 'owner' ? 'role: backend (sampling here)' : 'role: frontend (shared backend)');
    },
    log: (m) => output?.appendLine(m),
  });
  service.start();
}

function restartService(s: Settings): void {
  service?.dispose();
  startService(s);
}

function push(snap: Snapshot, history: HistoryPoint[]): void {
  try {
    statusBar?.update(snap);
    panel?.update({ snapshot: snap, history });
    if (output) {
      if (verbose) {
        const acc = snap.accelerators
          .map((a) => `${a.kind}=${a.available ? `${a.cards.length} cards` : 'n/a'}`)
          .join(' ');
        output.appendLine(
          `[${role ?? '?'}] ${snap.scope.kind} cpu=${snap.cpu.usage.toFixed(1)}% of ${snap.cpu.cores} mem=${snap.memory.used}/${snap.memory.total} ${acc}`,
        );
      }
      // Printing the process list is opt-in per window: it costs nothing to
      // format but quickly floods the channel at short intervals.
      if (settings.logProcesses && snap.processes.length) {
        writeProcessTable(snap, 'tick');
      }
    }
  } catch (err) {
    output?.appendLine(`render error: ${String(err)}`);
  }
}

/** Rank the busiest process (CPU leader marked '>', memory leader 'M'). */
function writeProcessTable(snap: Snapshot, why: string): void {
  if (!output) {
    return;
  }
  const rows = snap.processes.slice(0, Math.max(1, settings.processTop));
  let cpuLead = rows[0];
  let memLead = rows[0];
  for (const r of rows) {
    if ((r.cpuPct ?? 0) > (cpuLead.cpuPct ?? 0)) {
      cpuLead = r;
    }
    if (r.rss > memLead.rss) {
      memLead = r;
    }
  }
  output.appendLine(`top processes (${why}, ${new Date(snap.ts).toLocaleTimeString()}):`);
  for (const r of rows) {
    const mark = r === cpuLead ? '>' : r === memLead ? 'M' : ' ';
    output.appendLine(
      ` ${mark} ${String(r.pid).padStart(7)}  ${(r.cpuPct ?? 0).toFixed(1).padStart(6)}% cpu  ${(r.memPct ?? 0).toFixed(1).padStart(6)}% mem  ${bytes(r.rss).padStart(9)}  ${String(r.user ?? '?').padEnd(10)} ${r.name}`,
    );
  }
  const scoped = snap.scope.confined ? ` · ${snap.scope.kind}: ${snap.scope.detail}` : '';
  output.appendLine(
    `   legend: > cpu leader, M memory leader · cpu% of one core (${snap.cpu.cores} in scope) · mem% of ${bytes(snap.memory.total)}${scoped}`,
  );
}

export function deactivate(): void {
  service?.dispose();
}
