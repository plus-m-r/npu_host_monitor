# Changelog

All notable changes to this extension are documented here.

## [0.6.0] - 2026-12-24

### Added
- **Configurable, extensible data columns** — the process table and the accelerator table are now driven by a single column registry (`src/columns.ts`). Adding a metric column is one entry there plus, only if it needs a fresh file/query field, the collector that fills it.
  - Top-process columns: PID, User, Name, **State**, CPU, MEM, RSS, **VIRT**, **PPID**, **THR**, **NI**, **AGE**, **SWAP**, **Disk R**, **Disk W**, **CMD**. Everything except user/swap (from `/proc/<pid>/status`), the two disk counters (from `/proc/<pid>/io`) and CMD (from `/proc/<pid>/cmdline`) is parsed **for free** out of the one `stat` line the walk already reads, so enabling State/VIRT/PPID/THR/NI/AGE adds no file I/O at all.
  - Accelerator columns: Dev, Name, Health, Util, **AICore**, Memory, Mem%, **HBM**, **Mem-Use** (system memory), Temp, Power, **Power Cap**, **Mem Util**, **Encode**, **Decode**, **Fan**, **Bus**. Vendor-only columns are tagged by kind, so HBM/AICore show on NPU and Power Cap/Mem-Util/Encode/Decode/Fan on GPU, each silently skipped on the other.
- **`Host Monitor: Configure Columns…`** command and a `⚙ columns` chip in the panel toolbar open a multi-select picker per table. Each column shows what it costs (`free`, `/proc/<pid>/status`, …) and which device kind it applies to, so the trade-off is explicit before you enable it.
- Settings `npuMonitor.processes.columns` and `npuMonitor.accelerators.columns` (arrays of column ids, ordered). Changing either restarts the shared backend so collection matches display.
- **GPU / NPU device-memory curves**: each accelerator card now draws a second sparkline for HBM/VRAM usage alongside utilisation, on an auto-fitted byte band.
- **Chart-less cards repurpose their drag strip**: the Top Processes card has no curve to stretch, so its bottom strip now grows or shrinks the number of rows shown (live, with a floating count readout; double-click restores the configured top-N). This is a per-window view state like the layout, not a resampling — one shared strip pipeline drives a `chart` strategy for curve cards and a `rows` strategy for tables, so a future third mode is one new entry rather than new wiring.

### Changed
- **Container limits are found on the whole cgroup chain, not just the leaf.** The v2 reader used to look only at the cgroup named in `/proc/self/cgroup`, so when a runtime or systemd set `memory.max` / `cpu.max` on a **parent slice** (\u2026/pod….slice) while the leaf read `max`, nothing was detected and the panel fell back to host totals \u2014 e.g. a 125 GB container showing the machine's 1004 GB and every host core. It now walks leaf \u2192 ancestors \u2192 mount root and keeps the **tightest** limit, reading usage (`memory.current`, `memory.stat`, `cpu.stat`) charged at that same level, while the process set / io stay at the leaf so the host root is never reported as ours. This also narrows the top-process list back to the container's own pids once confinement is detected.
- **Unified "device present" rule.** A single predicate (`hasDevices` on the TS side, `accelPresent` in the webview) now decides whether an accelerator is worth drawing, and the panel, status bar and history curves all route through it. An absent vendor \u2014 no `nvidia-smi`/`npu-smi`, no device, a failed or unparseable query \u2014 contributes **no card and no status item**; its internal `reason` string (the old "… not found" text) is never surfaced, so no card can read "not found". A `nvidia-smi` driver-error banner is likewise parsed to zero devices rather than a phantom GPU.
- **The whole collector layer is async.** `cpu`, `memory`, `net`, `disk`, `cgroup` and `process` moved from `readFileSync` to `fs.promises` (a shared `src/collectors/asyncfs.ts` with a bounded-concurrency `mapLimit`). A sampling tick now issues independent `/proc` reads with `Promise.all` and paces the per-pid walk, so the extension host's main thread is no longer pinned for the duration of a tick. Behaviour and figures are unchanged.
- "Flexible collection" is real, not just display: the enabled accelerator columns become exactly the `nvidia-smi --query-gpu` field set (so hiding Encode stops the CLI computing `encoder.utilization`), and the extra per-pid files are read **only for surviving ranked rows and only when the matching column is enabled**.

### Tests
- `test/gpu.test.ts`: `hasDevices` as the single visibility gate, and a driver-error banner yields zero cards. `test/collectors.test.ts`: the history `Ring` evicts the oldest point past its capacity and stores nothing at capacity 0, locking in that sampling is bounded and self-trimming rather than accumulating. `test/columns.test.ts` (new): `procSources` cost gating, `nvidiaQueryFields` (dropping a column drops its field, order is deterministic, GPU-only fields excluded), `selectCols`, `toColView` metadata stripping, `accelColHasData`, and positional parsing against a reduced field list. `test/process.test.ts` extended with the free `stat` columns and `enrichProcesses` AGE maths; existing collector/cgroup/ipc tests converted to the async API. 72 tests pass.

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
