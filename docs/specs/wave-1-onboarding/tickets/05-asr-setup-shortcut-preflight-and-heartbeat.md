# 05: Standalone `setup --asr`, Progressive Device Default, Instant `ASR Preflight`, and Safe Node Heartbeat

**What to build:** Add a standalone `setup --asr` entry point skipping login, streamline interactive ASR setup to default cleanly to `auto` device selection (with explicit CLI `--asr-device` override), run a fast read-only `ASR Preflight` before mutating disk state, and emit safe Node-side progress heartbeats during long installation phases without loosening the 64 KiB subprocess output fuse.

**Blocked by:** 01: Seamless `global_config` Hot Reload and QR-First Guidance Unification

**Status:** ready-for-agent

- [ ] `bilibili-mcp setup --asr` skips credential authentication and jumps directly to `Managed Local ASR` installation, repair, or reconfiguration (still requiring TTY unless combined with `--non-interactive`; existing `--non-interactive --asr-model ... [--asr-device ...]` remains fully backward-compatible).
- [ ] Interactive `setup` and `setup --asr` apply progressive disclosure: prompt for model selection (`tiny` / `base` / `small [推荐]`, Enter defaults to `small`) and automatically use `auto` device preference without forcing beginners through an extra `auto`/`cpu`/`cuda` menu; power users can still pass `--asr-device <auto|cpu|cuda>` explicitly on the CLI.
- [ ] A read-only `ASR Preflight` (`runAsrPreflight`) runs before creating directories, creating a venv, or downloading files, checking:
  - Target ASR root safety (existing root must be a real non-symlink directory; nearest existing ancestor is inspectable/writable)
  - Python 3.9+ availability (honoring `BILIBILI_ASR_PYTHON`)
  - Combined free disk space covering both venv runtime budget and required model budget (accounting for reuse or verified partial downloads)
- [ ] Any `ASR Preflight` failure reports clear Chinese remediation guidance and exits non-zero with zero disk mutations.
- [ ] `MAX_INSTALLER_OUTPUT_BYTES` (64 KiB) remains enforced as the subprocess output fuse; long-running installation stages emit periodic Node-side heartbeat updates (stage + elapsed seconds + download byte progress when available) via `onStage`, and timers are always cleared in `finally` on completion, error, or abort.
- [ ] Offline unit and CLI tests verify `setup --asr`, progressive `auto` default, `--asr-device` override, every `ASR Preflight` failure mode (asserting zero disk writes), 64 KiB output fuse preservation, and Node-side heartbeat timer cleanup, and `npm run verify:local` passes.
