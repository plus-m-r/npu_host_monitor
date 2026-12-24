# NPU Host Monitor

Monitor the machine VS Code runs on — **Ascend NPU**, CPU, memory, network and disks — from the status bar and a lightweight panel.

Pure TypeScript. It reads `/proc` and `/sys` directly and parses `npu-smi`, so there are **no native builds and no third‑party runtime dependencies**. Built from scratch; not a fork of any existing monitor.

> Linux only for now. On Windows/macOS, open a remote window on a Linux host (Remote‑SSH / WSL / container) and install it there.

## Features

- **Status bar**: NPU / CPU / memory / temperature / network / disk, any subset, in your order, left or right.
- **Panel** (`Host Monitor: Open`, or click a status bar item): cards for NPU, CPU (per‑core), memory (htop‑style, cache not counted as used), network and disk, each with an in‑memory sparkline.
- **Ascend NPU**: per‑card AICore %, HBM used/total, power, temperature and health, parsed from `npu-smi` in a version‑tolerant way.
- **Graceful degradation**: no `npu-smi` / no device → the NPU card simply says so; system metrics keep working.
- **No telemetry**: everything stays in your VS Code window.

## NPU metrics

Collected from `npu-smi info`:

| Metric | Source column |
| --- | --- |
| AICore utilisation | `AICore(%)` |
| HBM memory | `HBM-Usage(MB)` |
| System memory | `Memory-Usage(MB)` |
| Power / Temperature | `Power(W)` / `Temp(C)` |
| Health | `Health` (OK / Warning / Critical) |

The parser anchors on device rows (an integer id plus a valid Health cell), never on the header, so it stays correct across generations (910B / 910B2/3/4, 950DT, …).

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `npuMonitor.refreshInterval` | `2` | Seconds between refreshes (0.5–60) |
| `npuMonitor.statusBar.items` | `["npu","cpu","memory"]` | Which figures to show, in order. Empty: none |
| `npuMonitor.statusBar.alignment` | `right` | `left` or `right` |
| `npuMonitor.history.points` | `180` | Samples kept in memory for sparklines. `0` disables charts |
| `npuMonitor.npu.enabled` | `true` | Collect NPU metrics via `npu-smi` |
| `npuMonitor.npu.command` | `npu-smi` | Path or name of the `npu-smi` executable |

## Commands

- `Host Monitor: Open`
- `Host Monitor: Refresh`
- `Host Monitor: Toggle verbose log`

## Development

```bash
npm install
npm run compile     # or npm run watch
npm test            # parser + collector unit tests (node:test)
```

Press **F5** to launch an Extension Development Host.

Package with `npx @vscode/vsce package` (set a real `publisher` in `package.json` first).

## Known limits

- Device index in a container maps to the host, not necessarily to `0`.
- Some older drivers do not print `HBM-Usage`; the card then shows what is available.
- No per‑process NPU table and no on‑disk history yet (planned).

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) — `SPDX-License-Identifier: LicenseRef-MITNC-1.0`.

Free for everyone **except** Anthropic, PBC and its affiliates/excluded parties, which are granted no license of any kind (see `LICENSE` Section 2). Copyright (c) 2026 The Shop.
