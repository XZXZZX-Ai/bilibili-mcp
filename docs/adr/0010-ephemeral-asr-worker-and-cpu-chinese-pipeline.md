# Use Dual Managed ASR Runtimes, Ephemeral Worker Reuse, and Range Audio Staging

Status: Accepted on 2026-12-23. Refines [ADR 0005](0005-chinese-first-open-asr-providers.md) while preserving [ADR 0006](0006-ephemeral-transcript-cache-and-mcp-v2-path.md) and [ADR 0008](0008-local-only-transcription.md).

## Context

The initial Wave 3 pass (2026-12-12) deferred SenseVoice on unresolved weight license wording (`FunASR/MODEL_LICENSE` §3) and fell back to autoregressive `faster-whisper small` on CPU (~60.3 s for 33.8 s of speech), shipped an unverified private `Fun-ASR-Nano` Python adapter that failed under bounded resources, spawned a cold recognition subprocess on every request (42.4 s cold GPU vs. 2.4 s warm GPU), decoded ranged audio linearly from 0 s with brittle 1-sample timestamp aborts, re-downloaded complete audio on consecutive range reads after partial HTTP downloads were deferred, and relied on volatile in-memory throughput calibration with a `local-first` preset.

Meanwhile, `k2-fsa/sherpa-onnx` now ships verified Apache-2.0 INT8 Chinese/bilingual models (`FireRedASR2-CTC`, `Cohere Transcribe 2.0 Nano`, `X-ASR Zipformer`, `Qwen3-ASR-0.6B`) runnable through its lightweight Python wheel (~21 MB) while reusing our existing cross-platform PyAV AAC decoder.

## Decision

- **Dual Managed Local ASR runtimes (no private framework adapters)**:
  - Add `sherpa-onnx` on top of the existing managed Python + PyAV runtime for a pure-CPU Chinese default, selecting **one** Apache-2.0/MIT winner after isolated same-machine qualification benchmarks (explicitly gated on owner download authorization).
  - Retain `faster-whisper` (with unified Silero VAD, container keyframe seeking, and general CTranslate2 directory imports including `medium`, `large-v3-turbo`, and Apache-2.0 Chinese fine-tunes) for legacy compatibility, multilingual workloads, and verified CUDA setups.
  - Retire the unverified private `Fun-ASR-Nano` Python adapter. Users running customized local PyTorch/GPU pipelines (such as local Fun-ASR-Nano deployments) integrate cleanly through the loopback OpenAI-compatible `/v1/audio/transcriptions` service contract ([ADR 0008](0008-local-only-transcription.md)).
- **Parent-bound Ephemeral ASR Worker (120 s idle TTL) with download-load overlap**:
  - Replace per-invocation cold subprocess teardown with a single-instance stdio child process owned by the MCP server (no listening TCP ports). It exits automatically after 120 s idle, on `stdin` EOF (parent exit), on provider/credential change, or on error/timeout.
  - Overlap initial Bilibili audio download with worker warmup/model load on cold starts.
- **Single-slot range-only Session Audio Staging (5 min TTL)**:
  - Keep at most one credential-isolated temporary audio file (<= 128 MiB, `0700` private temp subdirectory, 5-minute idle TTL) only after Transcript Range recognition so consecutive range queries on the same Part avoid repeated Bilibili CDN downloads without relying on fragile HTTP Range `sidx` splicing.
  - Delete immediately on whole-Part transcript completion (covered by memory-only `Session Transcript Cache`), slot replacement, credential reload, TTL expiry, or process exit, preserving [ADR 0006](0006-ephemeral-transcript-cache-and-mcp-v2-path.md)'s zero cross-session persistence guarantee.
- **Bilibili-native Metadata Contextual Biasing and simplified two-stage budgeting**:
  - Inject bounded, sanitized terms (<= 100 chars) extracted strictly from Video, Part, and matching Chapter titles according to each provider's declared biasing capability (`initial_prompt`, `prompt`, `hotwords`, or transparent skip); never read video descriptions or comments into recognition prompts.
  - Retire `local-first` and volatile in-memory throughput calibration. Keep only `on-demand` (default) and `smart` (opt-in), enforced via pre-download device-tier caps (calibrated from measured RTF, returning available Chapter/window suggestions on `ASR_BUDGET_EXCEEDED`) plus post-download VAD Active Speech Budget checks.

## Considered Options

- **Keep `faster-whisper` as the sole managed engine**: Rejected because autoregressive CPU throughput (~1.8 RTF on 16-core laptops) fails Wave 3's core Chinese CPU usability goal.
- **Require a Python-free native Node binding (`sherpa-onnx-node`) plus a new cross-platform AAC decoder immediately**: Rejected for Wave 3 because reusing PyAV inside the managed runtime unlocks ~10x CPU speedups immediately with one ~21 MB wheel instead of multiplying native cross-platform decoder maintenance.
- **Keep per-invocation cold subprocesses and zero inter-call audio staging**: Rejected because it sacrifices measured 17x warm GPU speedup and causes repeated multi-megabyte Bilibili downloads during multi-range lecture exploration.
- **Relax ADR 0008 to allow LAN or cloud ASR endpoints**: Rejected to preserve Wave 3's unambiguous local-only audio privacy boundary.

## Consequences

- `CONTEXT.md` adds `Ephemeral ASR Worker`, `Metadata Contextual Biasing`, `Session Audio Staging`, and `Active Speech Budget`, and retires `Local Transcription First` and `Deep Verification`.
- Pure-CPU Chinese default integration remains strictly gated behind isolated qualification evidence; engine-independent fixes (worker lifecycle, seeking, contextual biasing, staging, loopback fixes, simplified policy) can land incrementally before qualification runs.
- Every automated verification gate must assert zero orphaned worker processes and zero residual staged audio files after server shutdown.
