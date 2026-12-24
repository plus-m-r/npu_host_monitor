import * as vscode from 'vscode';
import { HistoryPoint, Snapshot } from '../core/types';
import { renderHtml } from '../webview/html';

export interface PanelData {
  snapshot: Snapshot;
  history: HistoryPoint[];
}

/**
 * A single editor-tab webview that renders the metric cards. It replays the
 * last payload to a panel that becomes visible again, and streams every new
 * snapshot while it is open.
 */
export class MonitorPanel {
  private panel: vscode.WebviewPanel | undefined;
  private last: PanelData | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {}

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
      if (msg && msg.type === 'ready') {
        this.post();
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

  private post(): void {
    if (this.panel && this.last) {
      this.panel.webview.postMessage({ type: 'snapshot', data: this.last });
    }
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
