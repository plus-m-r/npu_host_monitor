import * as vscode from 'vscode';
import { HistoryPoint, Snapshot } from './core/types';
import { SamplerOptions } from './core/sampler';
import { ItemKind, StatusBar } from './ui/statusBar';
import { MonitorPanel, PanelRequest } from './ui/panelView';
import { bytes } from './ui/format';
import { MonitorRole, MonitorService, monitorSocketPath } from './ipc/service';
import { ACCEL_COLUMNS, ColDef, DEFAULT_ACCEL_COLUMNS, DEFAULT_PROC_COLUMNS, PROC_COLUMNS, selectCols, toColView } from './columns';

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
  processColumns: string[];
  accelColumns: string[];
}

/** Per-window card layout, kept in workspaceState so it never leaks to other windows. */
interface Layout {
  hidden: string[];
  order: string[];
  /** Card id -> stretched chart height in px, written by the drag strips. */
  charts: Record<string, number>;
  /** Table card id -> displayed row count, written by a chart-less drag strip. */
  rows: Record<string, number>;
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
    processColumns: normalizeColumns(c.get<string[]>('processes.columns'), PROC_COLUMNS, DEFAULT_PROC_COLUMNS),
    accelColumns: normalizeColumns(c.get<string[]>('accelerators.columns'), ACCEL_COLUMNS, DEFAULT_ACCEL_COLUMNS),
  };
}

/**
 * Keep only ids that exist in the registry, in the user's order; fall back to the
 * default set when the config is empty (unset) so a fresh install still shows a
 * sensible table. Unknown ids are dropped rather than thrown on.
 */
function normalizeColumns(raw: string[] | undefined, registry: ColDef[], fallback: string[]): string[] {
  const ids = new Set(registry.map((c) => c.id));
  const kept = (raw ?? []).filter((x): x is string => typeof x === 'string' && ids.has(x));
  return kept.length ? kept : fallback.slice();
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
    processColumns: s.processColumns,
    accelColumns: s.accelColumns,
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
let layout: Layout = { hidden: [], order: [], charts: {}, rows: {} };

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
      processColumns: DEFAULT_PROC_COLUMNS.slice(),
      accelColumns: DEFAULT_ACCEL_COLUMNS.slice(),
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
      layout = { hidden: [], order: [], charts: {}, rows: {} };
      persistLayout();
      applyView();
    }),
    vscode.commands.registerCommand(`${NS}.setOutputLevel`, () => {
      verbose = !verbose;
      void vscode.window.showInformationMessage(`Host Monitor verbose log ${verbose ? 'on' : 'off'}`);
    }),
    vscode.commands.registerCommand(`${NS}.configureColumns`, () => void configureColumns()),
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
  const rows: Record<string, number> = {};
  for (const [id, n] of Object.entries(raw?.rows ?? {})) {
    if (typeof n === 'number' && n >= 1 && n <= 500) {
      rows[id] = Math.round(n);
    }
  }
  return {
    hidden: Array.isArray(raw?.hidden) ? raw!.hidden.filter((x): x is string => typeof x === 'string') : [],
    order: Array.isArray(raw?.order) ? raw!.order.filter((x): x is string => typeof x === 'string') : [],
    charts,
    rows,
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
  if (r.type === 'configColumns') {
    void configureColumns();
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
  } else if (r.type === 'resizeRows') {
    if (r.n > 0) {
      layout.rows[r.id] = clampInt(r.n, 1, 500);
    } else {
      delete layout.rows[r.id]; // double-click restores the configured top-N
    }
  } else if (r.type === 'resetLayout') {
    layout = { hidden: [], order: [], charts: {}, rows: {} };
  }
  persistLayout();
  applyView();
}

function applyView(): void {
  panel?.setView({
    hidden: layout.hidden,
    order: layout.order,
    charts: layout.charts,
    rows: layout.rows,
    chartHeight: settings.chartHeight,
    role,
    processRows: settings.processTop,
    memoryScale: settings.memoryScale,
    processColumns: selectCols(PROC_COLUMNS, settings.processColumns).map(toColView),
    accelColumns: selectCols(ACCEL_COLUMNS, settings.accelColumns).map(toColView),
  });
}

/**
 * QuickPick-based column editor. One multi-select per table; cancelling a
 * prompt leaves that table's config untouched, so the user can tune the process
 * columns without accidentally resetting the accelerator ones.
 */
async function configureColumns(): Promise<void> {
  const procIds = await pickColumns('Top Processes columns', PROC_COLUMNS, settings.processColumns);
  const accelIds = await pickColumns('Accelerator columns (NPU / GPU)', ACCEL_COLUMNS, settings.accelColumns);
  if (procIds) {
    await saveColumns('processes.columns', procIds, DEFAULT_PROC_COLUMNS);
  }
  if (accelIds) {
    await saveColumns('accelerators.columns', accelIds, DEFAULT_ACCEL_COLUMNS);
  }
}

/**
 * Present the registry as a canPickMany list ordered exactly as the table will
 * render. The resolved ids follow registry order (not click order) so the saved
 * config stays stable and diffable. Resolves undefined when hidden without
 * accepting.
 */
async function pickColumns(title: string, registry: ColDef[], current: string[]): Promise<string[] | undefined> {
  const on = new Set(current);
  return new Promise<string[] | undefined>((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.title = title;
    qp.placeholder = 'Select the columns to show (order is preserved)';
    qp.canSelectMany = true;
    qp.items = registry.map((c) => ({ label: c.label, description: columnHint(c), picked: on.has(c.id) }));
    let settled = false;
    const finish = (v: string[] | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      qp.dispose();
      resolve(v);
    };
    qp.onDidAccept(() => {
      const chosen = new Set(qp.selectedItems.map((i) => i.label));
      finish(registry.filter((c) => chosen.has(c.label)).map((c) => c.id));
    });
    qp.onDidHide(() => finish(undefined));
    qp.show();
  });
}

/** Grey hint beside each column: which device kind it applies to and what it costs to collect. */
function columnHint(c: ColDef): string {
  const scope = c.kinds ? c.kinds.join('/') : 'all';
  if (c.src) {
    return `${scope} · /proc/<pid>/${c.src}`;
  }
  return `${scope} · free`;
}

/** Persist a column id list; empty selections fall back to the defaults. */
async function saveColumns(key: string, ids: string[], fallback: string[]): Promise<void> {
  const cfg = vscode.workspace.getConfiguration(NS);
  const value = ids.length ? ids : fallback;
  try {
    await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
  } catch {
    // Workspace storage can be locked (e.g. untrusted folder); global still works.
    await cfg.update(key, value, vscode.ConfigurationTarget.Global);
  }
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
    b.shareBackend !== a.shareBackend ||
    b.processColumns.join(',') !== a.processColumns.join(',') ||
    b.accelColumns.join(',') !== a.accelColumns.join(',')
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
