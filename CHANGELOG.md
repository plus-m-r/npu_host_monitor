# Changelog

All notable changes to this extension are documented here.

## [0.5.0] - 2026-12-24

### Added
- **Container-aware scope** (`src/collectors/cgroup.ts`). `/proc/meminfo` and `/proc/stat` describe the host even inside a container, so a session bounded by a cgroup used to report somebody else's machine. When our own cgroup is actually bounded, every figure now switches to its budget:
  - CPU percent comes from `cpu.stat usage_usec` against the quota or `cpuset`, so **100% means the container's own budget is burnt** (measured: 62.8% of a `0.75` CPU quota while the host sat at 3.9%). The header reads `of 0.75 cores` — a quota is fractional — and a plain quota gets no per-core strip, because it says nothing about *which* cores ran; a `cpuset` does, labelled with the real cpu ids.
  - `throttled_usec` is reported as a share of the interval: the reason a bounded container feels slow (measured 15.8% throttled under a 75% quota).
  - Memory uses `memory.max` as the denominator with charged `anon` as used and `file` as cache, plus `memory.swap.max` — the `docker stats` / OOM-accounting view (measured `320.0 MB` total instead of the host's `15794.5 MB`).
  - The process walk is narrowed to the pids in `cgroup.procs`, so host neighbours no longer leak into the list (measured 1 row instead of 8).
  - Disk I/O comes from this cgroup's `io.stat` / v1 `blkio.io_service_recursive`.
  - Both cgroup layouts are handled (v2 unified, v1 per-controller), plus `/.dockerenv`, `/run/.containerenv`, `/dev/.lxc-boot-id` and `/proc/1/cgroup` as hints, so an *unlimited* container still confines itself while stating `unlimited, host totals apply`.
- Every confined card keeps a `whole host` reference line, the panel header shows a `container` / `host` badge with the resolved detail, and the affected status bar items get a `$(container)` marker.
- **Charts can be stretched per card**: drag the grip at the bottom of a card (24–600 px), double-click to restore. The sparkline `viewBox` is unitless with `vector-effect="non-scaling-stroke"`, so height buys amplitude without thickening the line. Heights are per-window, like the rest of the layout.
- Settings `npuMonitor.scope.mode` (`auto` | `host` | `container`, default `auto`) and `npuMonitor.panel.chartHeight` (default `72`).

### Fixed
- **The root cgroup was read as if it were ours.** When an attribute was missing under our own cgroup path, the lookup fell back to `/sys/fs/cgroup/<file>` — which on a host describes *everybody*. A plain host session therefore claimed the machine's `io.stat` as container I/O (measured: a false `26.5 MB/s` read rate, `ioScoped: true`). Lookup now distinguishes the two worlds: on a host only our own path is ever read, and the mount root is a fallback solely inside a namespace where it genuinely is us.
- A confined cgroup without io accounting now shows **no** disk figure (`null`, rendered as `—`, and no series) instead of the host's `diskstats`; the card says `this cgroup has no io accounting`.
- A layout gesture (resize or reorder) used to snap back until the next snapshot arrived, because the local payload was not updated and any snapshot that landed mid-gesture was dropped outright. Layout changes are now echoed into the cached payload immediately, and a payload received during a gesture is kept and painted when it ends.

### Security
- The container probe is read-only by construction: `/proc/self/cgroup`, files under our own cgroup directory, and `access()` on marker files. Nothing writes to `/sys/fs/cgroup`, nothing is created or chmod'ed, no other user's `/proc/<pid>` is opened, and no additional privileged command is run; every unreadable file degrades to the host figure rather than an error, so a locked-down container cannot break the panel.

### Tests
- `test/cgroup.test.ts` (new, 21 cases): both `/proc/self/cgroup` layouts, `cpuset` range expansion, `cpu.max` quota maths, `io.stat` summing, the six scope-resolution outcomes, cgroup memory arithmetic, `candidatePaths`, `cgroupIoRates`, plus live invariants that `readCGroup` never substitutes the root cgroup on a host and that `scopeMode: "host"` reads no cgroup at all. 56 tests pass.

## [0.4.1] - 2026-12-24

### Fixed
- **Memory looked frozen.** The collector was correct (verified against `free -b`; `used` drifts ~9 MB / 2 s on an idle host), but the presentation hid it:
  - `bytes()` rounded to one decimal, i.e. a 100 MB step at GB scale — 2.5894 GB and 2.5803 GB both printed as "2.6 GB". Memory now uses a 3-significant-digit formatter (`2.59 GB` vs `2.58 GB`).
  - The memory sparkline was pinned to a 0..MemTotal axis, so real drift spanned 0.10 px of the 42 px chart. It now fits the observed band (same drift spans 10.20 px) and prints that band under the chart, so the auto scale cannot mislead.
  - The memory card had no percentage at all; it now leads with `16.8%` plus a bar, and the status bar item uses one decimal instead of a rounded integer.

### Added
- Setting `npuMonitor.memory.chartScale`: `auto` (default, fitted band) or `total` (absolute 0..MemTotal perspective). Per-window, like all display settings.
- `parseMeminfo()` extracted from `readMemory()` so the htop-style arithmetic is unit-testable without racing the live `/proc`.

## [0.4.0] - 2026-12-24

### Added
- **Top processes card**: a new collector reads `/proc/<pid>/stat` and ranks the busiest processes by CPU (htop convention: delta of `utime+stime` / USER_HZ / interval, 100% = one core) and by memory (RSS), showing PID, owner, name, CPU%, MEM% and RSS. The backend keeps the union of both rankings, so a memory hog is never hidden by an idle-CPU filter.
- **Frontend-owned card layout**: the panel now has a toolbar of chips to show/hide any card and drag-to-reorder, persisted in `workspaceState`. Each window keeps its own layout; the shared backend is unaffected.
- Settings `npuMonitor.processes.top` (rows per ranking, `0` skips `/proc/<pid>` reads altogether) and `npuMonitor.processes.log` (print the list to the output channel on every refresh, off by default).
- Commands `Host Monitor: Print Top Processes` (one-off dump with the CPU / memory leaders marked) and `Host Monitor: Reset Panel Card Layout`.

### Changed
- Sortable process-table header (CPU / MEM) is pure view state, so switching the ranking never re-queries the backend.

## [0.3.0] - 2026-12-24

### Added
- **Many frontends, one backend.** Multiple VS Code / Remote-SSH windows on the same host now share a single sampling process. On activation one window elects itself as the backend (over a per-user Unix domain socket) and runs the one `Sampler`; the rest connect and reuse its snapshots, so `npu-smi` / `nvidia-smi` is forked once per host instead of once per window. If the backend window closes, a remaining window re-elects itself automatically.
- Setting `npuMonitor.shareBackend` (default `true`) to opt out and let each window sample independently.

### Changed
- An absent accelerator (no `npu-smi` / no device) no longer renders a placeholder card in the panel; only devices that are actually present get a card.
- Display settings (status bar items / alignment) stay per-window, while sampling settings are owned by the backend and re-applied via re-election.

## [0.2.1] - 2026-12-24

### Changed
- Panel usage metrics now use net-style sparkline curves instead of progress bars (CPU, memory, and per-accelerator utilisation).
- Kept the multi-core per-core grid on the CPU card.
- Memory card now lists cache / buffers / free / swap as text rows under its curve.

## [0.2.0] - 2026-12-24

### Added
- **NVIDIA GPU support** via `nvidia-smi` (CSV query interface, robust to driver/version differences): per-GPU utilization, memory used/total, temperature, power.
- Pluggable accelerator layer (Strategy + Template Method): Ascend NPU and NVIDIA GPU share one `AcceleratorProvider` contract; the sampler and UI no longer special-case a vendor.
- Flexible, data-driven panel layout: one card is rendered per available accelerator, so NPU and GPU coexist and new vendors need no UI change.
- Settings `npuMonitor.gpu.enabled` and `npuMonitor.gpu.command`; status bar gains a `gpu` item and `temp` now spans all accelerators.
- Graceful degradation when `nvidia-smi` is absent, independent of NPU.

## [0.1.0] - 2026-12-24

### Added
- First release (MVP).
- Status bar items for NPU, CPU, memory, temperature, network and disk, configurable order and alignment.
- Lightweight webview panel with NPU / CPU / memory / network+disk cards and in-memory sparklines.
- Ascend NPU metrics by parsing `npu-smi` (per-card AICore %, HBM usage, power, temperature, health).
- System metrics read directly from `/proc` and `/sys` (CPU per-core, meminfo, net/dev, diskstats).
- Graceful degradation when `npu-smi` or an Ascend device is not present.
- Linux only. No telemetry, no third-party runtime dependencies.
