# 06: Integrate managed sherpa-onnx CPU runtime into worker, setup, and budgets

**What to build:** Ship the single Ticket 05 winning Apache-2.0 `sherpa-onnx` model as the managed pure-CPU Chinese default on top of the existing managed Python + PyAV runtime, wired into the Ephemeral ASR Worker, setup wizard, contextual biasing, and calibrated budgets.

**Blocked by:** 03: Add parent-bound Ephemeral ASR Worker, download-load overlap, and Session Audio Staging; 04: Add Metadata Contextual Biasing and two-stage Chapter-guided budgeting; 05: Qualify an Apache-2.0 sherpa-onnx pure-CPU Chinese default

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 1, 2, 7, 9, 11

- [ ] Install `sherpa-onnx` (~21 MB wheel) and the single verified Ticket 05 Apache-2.0 model inside the managed Python + PyAV runtime with full preflight checks, resumable verified downloads, SHA-256 integrity checks, atomic publication, and preserved compatibility for existing `faster-whisper` installs.
- [ ] Execute `sherpa-onnx` recognition through the shared Ephemeral ASR Worker, container keyframe seeking, VAD segmentation, Part-relative timestamp restoration, and declared contextual biasing capability (`hotwords` if transducer, or clean skip if unsupported).
- [ ] Calibrate the pure-CPU `Smart` pre-download duration cap from Ticket 05's measured CPU RTF (unlocking wider automatic coverage when sub-real-time throughput is confirmed) while preserving all hard resource ceilings.
- [ ] Update `setup --asr` and `doctor --json` progressive-disclosure recommendations so pure-CPU laptops default to the fast `sherpa-onnx` Chinese profile, verified CUDA machines get honest `faster-whisper` GPU recommendations, and advanced choices remain one step away without mutating existing working selections.
- [ ] Verify with isolated installer, worker, range, budget, and doctor tests plus `npm run verify:local` and `npm run test:fake-ip`.
