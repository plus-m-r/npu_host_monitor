# Changelog

All notable changes to this extension are documented here.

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
