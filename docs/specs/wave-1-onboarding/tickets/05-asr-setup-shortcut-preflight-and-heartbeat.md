# 05: Standalone `setup --asr`, Progressive Device Default, Instant `ASR Preflight`, and Safe Node Heartbeat

**What to build:** Add a standalone `setup --asr` entry point skipping login, streamline interactive ASR setup to default cleanly to `auto` device selection (with explicit CLI `--asr-device` override), run a fast read-only `ASR Preflight` before mutating disk state, and emit safe Node-side progress heartbeats during long installation phases without loosening the 64 KiB subprocess output fuse.

**Blocked by:** 01: Seamless `global_config` Hot Reload and QR-First Guidance Unification

**Status:** done

- [x] `bilibili-mcp setup --asr` skips credential authentication and jumps directly to `Managed Local ASR` installation, repair, or reconfiguration (still requiring TTY unless combined with `--non-interactive`; existing `--non-interactive --asr-model ... [--asr-device ...]` remains fully backward-compatible).
- [x] Interactive `setup` and `setup --asr` apply progressive disclosure: prompt for model selection (`tiny` / `base` / `small [推荐]`, Enter defaults to `small`) and automatically use `auto` device preference without forcing beginners through an extra `auto`/`cpu`/`cuda` menu; power users can still pass `--asr-device <auto|cpu|cuda>` explicitly on the CLI.
- [x] A read-only `ASR Preflight` (`runAsrPreflight`) runs before creating directories, creating a venv, or downloading files, checking:
  - Target ASR root safety (existing root must be a real non-symlink directory; nearest existing ancestor is inspectable/writable)
  - Python 3.9+ availability (honoring `BILIBILI_ASR_PYTHON`)
  - Combined free disk space covering the venv runtime budget and the required model budget, including same-model reuse. Verified partial-download accounting belongs to Ticket 06.
- [x] Any `ASR Preflight` failure reports clear Chinese remediation guidance and exits non-zero with zero disk mutations.
- [x] `MAX_INSTALLER_OUTPUT_BYTES` (64 KiB) remains enforced as the subprocess output fuse. Long-running installation stages emit periodic Node-side heartbeat updates via `onStage` with the stage and elapsed seconds. The download stage identifies Hugging Face. Live byte counts depend on Ticket 06. Timers are cleared in `finally` on completion, error, or abort.
- [x] Offline unit and CLI tests verify `setup --asr`, progressive `auto` default, `--asr-device` override, read-only preflight failures, the 64 KiB output fuse, and heartbeat timer cleanup.
- [x] `npm run verify:local` passes on the host (54 test files, 1,428 tests passed, build, package contents, and isolated runtime checks including `setup --asr` preflight zero-write OK).
