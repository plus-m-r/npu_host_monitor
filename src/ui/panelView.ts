import * as vscode from 'vscode';
import { HistoryPoint, Snapshot } from '../core/types';
import { PanelViewState, renderHtml } from '../webview/html';

export interface PanelData {
  snapshot: Snapshot;
  history: HistoryPoint[];
}

/** Layout requests coming from the webview; all of them are per-window. */
export type PanelRequest =
  | { type: 'ready' }
  | { type: 'toggleCard'; id: string }
  | { type: 'orderCards'; ids: string[] }
  | { type: 'resizeChart'; id: string; px: number }
  | { type: 'resetLayout' };

/**
 * A single editor-tab webview that renders the metric cards. It replays the
 * last payload to a panel that becomes visible again, and streams every new
 * snapshot while it is open. Which cards are shown and in what order is owned
 * by the frontend (this window), never by the shared backend.
 */
export class MonitorPanel {
  private panel: vscode.WebviewPanel | undefined;
  private last: PanelData | undefined;
  private view: PanelViewState = { hidden: [], order: [], charts: {}, chartHeight: 72, processRows: 8, memoryScale: 'auto' };

  constructor(private readonly context: vscode.ExtensionContext, private readonly onRequest: (r: PanelRequest) => void) {}

  open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.post();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'npuMonitor',
      'Host Monitor',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
      },
    );
    this.panel = panel;

    const cspSource = panel.webview.cspSource;
    panel.webview.html = renderHtml(panel.webview, this.context.extensionUri, cspSource);

    panel.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg.type !== 'string') {
        return;
      }
      if (msg.type === 'ready') {
        this.onRequest({ type: 'ready' });
        this.post();
        return;
      }
      if (msg.type === 'toggleCard' && typeof msg.id === 'string') {
        this.onRequest({ type: 'toggleCard', id: msg.id });
        return;
      }
      if (msg.type === 'orderCards' && Array.isArray(msg.ids)) {
        this.onRequest({ type: 'orderCards', ids: msg.ids.filter((i: unknown): i is string => typeof i === 'string') });
        return;
      }
      if (msg.type === 'resizeChart' && typeof msg.id === 'string') {
        this.onRequest({ type: 'resizeChart', id: msg.id, px: Number(msg.px) || 0 });
        return;
      }
      if (msg.type === 'resetLayout') {
        this.onRequest({ type: 'resetLayout' });
      }
    });

    panel.onDidDispose(() => {
      this.panel = undefined;
    });

    this.post();
  }

  update(data: PanelData): void {
    this.last = data;
    if (this.panel && this.panel.visible) {
      this.post();
    }
  }

  /** Push a new layout / display config into an already-open panel. */
  setView(view: PanelViewState): void {
    this.view = view;
    this.post();
  }

  private post(): void {
    if (this.panel && this.last) {
      this.panel.webview.postMessage({ type: 'snapshot', data: { ...this.last, ...this.view } });
    }
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
