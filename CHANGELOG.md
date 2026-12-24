# Changelog

All notable changes to this extension are documented here.

## [0.1.0] - 2026-12-24

### Added
- First release (MVP).
- Status bar items for NPU, CPU, memory, temperature, network and disk, configurable order and alignment.
- Lightweight webview panel with NPU / CPU / memory / network+disk cards and in-memory sparklines.
- Ascend NPU metrics by parsing `npu-smi` (per-card AICore %, HBM usage, power, temperature, health).
- System metrics read directly from `/proc` and `/sys` (CPU per-core, meminfo, net/dev, diskstats).
- Graceful degradation when `npu-smi` or an Ascend device is not present.
- Linux only. No telemetry, no third-party runtime dependencies.
