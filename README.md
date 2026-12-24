# NPU Host Monitor

Monitor the machine VS Code runs on — **Ascend NPU**, CPU, memory, network and disks — from the status bar and a lightweight panel.

Pure TypeScript. It reads `/proc` and `/sys` directly and parses `npu-smi`, so there are **no native builds and no third‑party runtime dependencies**. Built from scratch; not a fork of any existing monitor.

> Linux only for now. On Windows/macOS, open a remote window on a Linux host (Remote‑SSH / WSL / container) and install it there.

## Features

- **Status bar**: NPU / CPU / memory / temperature / network / disk, any subset, in your order, left or right.
- **Panel** (`Host Monitor: Open`, or click a status bar item): cards for NPU, CPU (per‑core), memory (htop‑style, cache not counted as used), network and disk, each with an in‑memory sparkline.
- **Your layout, per window**: the panel toolbar toggles any card on/off and drag‑reorders them; the strip at the bottom of a card drags its charts taller or shorter (double‑click it to reset). On a card with no curve — Top Processes — that same strip instead grows or shrinks how many rows are shown. The choice is stored in the window's workspace state, and every window keeps its own.
- **Container-aware scope**: when VS Code runs inside a container or a bounded slice, the numbers are the *container's* — its CPU quota (`0.75` core is a real budget here), its `cpuset`, its `memory.max` — not the machine's. See [Container vs. host scope](#container-vs-host-scope).
- **Top processes**: `/proc/<pid>/stat` is ranked by CPU (delta of `utime+stime`, 100% = one core) and by memory (RSS). Click the CPU / MEM header to re-sort; the sampler keeps the union of both rankings so a quiet memory hog still shows up. The columns are configurable — see [Configurable columns](#configurable-columns). The walk behind this card runs only while the panel is open (or `processes.log` is on), because nothing else consumes it.
- **Ascend NPU**: per‑card AICore %, HBM used/total, power, temperature and health, parsed from `npu-smi` in a version‑tolerant way.
- **Graceful degradation**: no `npu-smi` / no device → that accelerator contributes **no card**; system metrics keep working.
- **Many windows, one reading per machine**: each VS Code / Remote‑SSH window samples on its own, so no window depends on another one being alive. What they share is the *readings*: whoever needs a figure collects it and hands it over through a small stamped file under `$XDG_RUNTIME_DIR` (or `/tmp`), and the others reuse it while it is fresh — so `/proc/stat`, `/proc/meminfo`, `/proc/net/dev`, `/proc/diskstats`, the cgroup files, the `/proc/<pid>` walk and the `npu-smi` / `nvidia-smi` output are each collected about once per host per interval instead of once per window. Rates stay each window’s own: a borrowed reading is stamped with when it was taken, and the delta is divided by that. Toggle with `npuMonitor.shareSamples`.
- **No telemetry**: everything stays on your host.

## Configurable columns

Both tables are driven by one registry (`src/columns.ts`), so which metrics you see — and, for the expensive ones, which you actually pay to collect — is yours to choose. Use the **`Host Monitor: Configure Columns…`** command or the `⚙ columns` chip in the panel toolbar; each column shows its cost and which device it applies to before you turn it on.

- **Process columns**: `pid`, `user`, `name`, `state`, `cpu`, `mem`, `rss`, `vsize`, `ppid`, `threads`, `nice`, `etime` (AGE), `swap`, `ioR`, `ioW`, `cmdline`. Everything except user/swap (from `/proc/<pid>/status`), the disk counters (from `/proc/<pid>/io`) and cmdline comes out of the single `stat` line the walk already reads, so adding State / VIRT / PPID / THR / NI / AGE is **free of extra I/O**. The remaining files are read only for the ranked survivors, and only when a visible column asks for them.
- **Accelerator columns**: `dev`, `name`, `health`, `util`, `aiCore`, `mem`, `memPct`, `hbm`, `sysMem`, `temp`, `power`, `plim`, `memUtil`, `enc`, `dec`, `fan`, `bus`. Vendor-only ones are tagged by kind — AICore / HBM / system-memory on Ascend NPU, power-cap / mem-util / encode / decode / fan on NVIDIA GPU — and are skipped automatically on the other. For NVIDIA the enabled set becomes **exactly** the `nvidia-smi --query-gpu` field list, so hiding a column really does reduce the CLI work.

Adding a new metric is one entry in the registry plus, only if it needs a fresh file or query field, the collector code that fills it. Because column selection changes what gets collected, editing either setting restarts this window's sampler.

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

## Memory numbers

`used` follows the htop definition: **`MemTotal - MemAvailable`**, i.e. reclaimable page cache and buffers do *not* count as used. So `2.5 GB used / 12.6 GB free / 15.4 GB total` is self-consistent, and it differs slightly from `free -m`, which subtracts all of buff/cache.

On an idle host this figure legitimately drifts by only single-digit MB per refresh. To keep that from reading as a stalled sensor, memory prints three significant digits (`2.59 GB`), leads with a one-decimal percentage, and draws its trend on an auto-fitted band that is labelled under the chart. Set `npuMonitor.memory.chartScale` to `total` to pin the axis to 0..MemTotal instead.

## Container vs. host scope

`/proc/meminfo` and `/proc/stat` describe the **host** even inside a container (unless `lxcfs` is mounted), so a devcontainer pinned to 4 CPUs and 8 GB would happily report 94 cores and 15.4 GB. When the cgroup this extension runs in is actually bounded, everything switches to the container's own budget:

| Card | Inside a confined cgroup |
| --- | --- |
| CPU | Percent of the container's quota or `cpuset`, from `cpu.stat usage_usec` — **100% means the quota is fully burnt**, not the machine busy. A quota is fractional, so the header reads `of 0.75 cores`. Percentages never split across invisible cores, so there is no per-core strip for a plain quota (a `cpuset` does get one, labelled with the real cpu ids). |
| Throttling | `throttled_usec` share of the interval, i.e. how much of the window the kernel refused to schedule us — the usual reason a bounded container feels slow. |
| Memory | `memory.max` as the denominator, charged `anon` as used and `file` as cache, `memory.swap.max` for swap — the `docker stats` / OOM-accounting view. |
| Processes | Only the pids listed in `cgroup.procs`, so host neighbours do not leak into the list. |
| Disk | Bytes from this cgroup's `io.stat`. If the io controller is not delegated to us, the card shows **nothing** rather than the host's `diskstats`. |
| Network | Left host-wide on purpose: a container has its own network namespace, so `/proc/net/dev` is already the container's traffic. |

Every confined card also keeps a `whole host` reference line, so the two views are never confused, and the status bar shows a `$(container)` marker plus the resolved scope (`cgroup v2 · 0.75 CPU quota · 0.31 GB limit`).

`npuMonitor.scope.mode` picks the policy: `auto` (default — confine only when a limit really exists), `host` (always the machine, and no cgroup file is read at all), `container` (force cgroup accounting even for an unlimited container).

Two rules keep the two kinds of figure from being confused for each other. **A budget is the tightest finite limit anywhere on our chain of cgroups**, because the kernel enforces every ancestor's limit on us and runtimes/systemd routinely set it on a parent slice rather than on the leaf we sit in — reading only the leaf sees `max` and concludes the whole machine is ours. Only inside a private cgroup namespace (where the mount shows nothing but our own subtree) are ancestors consulted at all; on a host session just our own cgroup is. **Usage, the process set and io come from the leaf**, because a level above us also counts processes that are not ours. Both cgroup layouts are handled: v2 unified, and v1 with one mount per controller — where `memory.memsw.*` is memory *plus* swap (so the swap budget is the difference, not the file's value) and the io counters live in `blkio.throttle.io_service_bytes[_recursive]`.

All of it is read-only: `/proc/self/cgroup`, the files under our own cgroup directory, and the existence of marker files such as `/.dockerenv`. Nothing is ever written to `/sys/fs/cgroup`, no directory is created, no other user's `/proc/<pid>` is opened, and no extra-privileged command is run — anything a locked-down container forbids simply degrades to the host figure with a note instead of an error.

## Chart amplitude

Auto-fitted bands already make a slow drift visible, but a short trend window is still a short line. Drag the grip at the bottom of any card between 24 and 600 px to stretch just that card's charts; double-click restores `npuMonitor.panel.chartHeight` (72 by default). The sparklines scale through `viewBox` with `vector-effect="non-scaling-stroke"`, so height changes amplitude without thickening the line.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `npuMonitor.refreshInterval` | `2` | Seconds between refreshes (0.5–60) |
| `npuMonitor.statusBar.items` | `["npu","cpu","memory"]` | Which figures to show, in order. Empty: none |
| `npuMonitor.statusBar.alignment` | `right` | `left` or `right` |
| `npuMonitor.history.points` | `180` | Samples kept in memory for sparklines. `0` disables charts |
| `npuMonitor.npu.enabled` | `true` | Collect NPU metrics via `npu-smi` |
| `npuMonitor.npu.command` | `npu-smi` | Path or name of the `npu-smi` executable |
| `npuMonitor.gpu.enabled` / `.command` | `true` / `nvidia-smi` | GPU equivalent |
| `npuMonitor.shareSamples` | `true` | Reuse another window's raw readings on this machine (`/proc` counters, cgroup limits, accelerator CLI output) |
| `npuMonitor.processes.top` | `8` | Rows kept per ranking; `0` skips reading `/proc/<pid>` entirely |
| `npuMonitor.processes.log` | `false` | Print the top-process list to the output channel each refresh |
| `npuMonitor.processes.columns` | `pid,user,name,cpu,mem,rss` | Ordered column ids for the top-process table (see [Configurable columns](#configurable-columns)) |
| `npuMonitor.accelerators.columns` | `dev,name,health,util,mem,temp,power` | Ordered column ids for the NPU/GPU table; the enabled set drives the `nvidia-smi` query fields |
| `npuMonitor.scope.mode` | `auto` | `auto` confines to the container budget when a cgroup limit exists, `host` always reports the machine, `container` forces cgroup accounting |
| `npuMonitor.panel.chartHeight` | `72` | Default chart height in px (24–600); per-card drag overrides it, double-click restores it |
| `npuMonitor.memory.chartScale` | `auto` | Memory trend axis: `auto` fits the observed band, `total` pins it to 0..MemTotal |

Display settings (status bar items, alignment, panel card layout and heights, how many process rows to show) are per window; sampling settings (`refreshInterval`, providers, `processes.top`, `scope.mode`) rebuild this window's sampler.

## Commands

- `Host Monitor: Open`
- `Host Monitor: Refresh`
- `Host Monitor: Print Top Processes` — one-off dump; `>` marks the CPU leader, `M` the memory leader
- `Host Monitor: Reset Panel Card Layout`
- `Host Monitor: Configure Columns…` — pick which columns the process and accelerator tables show (and, for the costly ones, what gets collected)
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
- Process CPU% is percent of a single core, so a multi-threaded job can exceed 100%. Owners come from `/etc/passwd`; a process whose `status` file you may not read shows `?`.
- The process list is host-wide unless the cgroup is confined, in which case it is the container's own pids — there is no per‑process NPU/GPU attribution and no on‑disk history yet (planned).
- `scope.mode = "container"` on a host that has no readable `cpu.stat` / `memory.current` for our slice falls back to host figures, because there is nothing to attribute usage to.
- Hosts with `lxcfs` or a fully namespaced `/proc` already report container numbers by themselves; the cgroup path is then only used for the budget, not the counters.
- With `npuMonitor.shareSamples` on, a figure can be up to one refresh interval older than the moment you looked at it, since it may have been collected by another window. It is never older than the interval this window would have waited anyway, its rate is computed from the instant it was actually taken, and a reading produced by a different machine, container or command line is discarded rather than reused — relevant when `$TMPDIR` is a shared network mount. The shared files are a few tens of kilobytes per interval, in a `0700` per-user directory.
- Sharing only saves work when the windows ask at different moments, which is what opening them at different times gives. Two windows that ask within a few milliseconds of each other both find nothing to reuse and each collect for themselves — the same cost as with sharing switched off, and the reason there is no lock, queue or owner here at all.
- `Host Monitor: Print process table` on a window whose panel has never been open needs two runs: the first walk can only seed the counters, the ranking needs a previous sample.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) — `SPDX-License-Identifier: LicenseRef-MITNC-1.0`.

Free for everyone **except** Anthropic, PBC and its affiliates/excluded parties, which are granted no license of any kind (see `LICENSE` Section 2). Copyright (c) 2026 The Shop.
