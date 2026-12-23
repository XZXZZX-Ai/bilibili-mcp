# Wave 3 v2 Specification: Evidence-Grade Local ASR Pipeline and Pure-CPU Chinese Qualification

- **Triage Label:** `ready-for-agent` (Tickets 01–04 unblocked; Ticket 05 gated on explicit owner download authorization)
- **Target Branch:** `feat/v2-polish`
- **Scope:** Architecture refinement confirmed on 2026-12-23 following reframed domain review of the [2026-12-12 Wave 3 baseline](../wave-3-local-asr/spec.md).
- **Authority:** [Domain terms](../../../CONTEXT.md), [standards](../../../CODING_STANDARDS.md), [navigation](../../adr/0001-navigable-transcript-interface.md), [providers](../../adr/0005-chinese-first-open-asr-providers.md), [cache](../../adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md), [upstream errors](../../adr/0007-three-layer-upstream-risk-protection.md), [local processing](../../adr/0008-local-only-transcription.md), [worker and CPU Chinese pipeline](../../adr/0010-ephemeral-asr-worker-and-cpu-chinese-pipeline.md).

## Problem Statement

After the initial Wave 3 delivery, four practical gaps remain for Evidence Users and Workflow Integrators transcribing Bilibili Videos without usable captions:

1. **Slow pure-CPU Chinese default and unused runtime leverage**: Deferring SenseVoice left pure-CPU laptop users on autoregressive `faster-whisper small` (~60 s for 34 s of speech on 16-core CPU), while every call cold-starts a new Python process (paying ~42 s cold GPU vs. ~2.4 s warm GPU and repeated CPU model loads).
2. **Fragile real-world audio handling and repeated long-video downloads**: Ranged recognition decodes linearly from 0 s and aborts on sub-millisecond AAC timestamp jitter; after deferring HTTP Range partial downloads, consecutive Transcript Range reads on one long Part re-download the entire audio file each time.
3. **Unused Bilibili-native accuracy signals and coarse budget walls**: Recognition ignores Video, Part, and Chapter titles that already identify technical terms and mixed Chinese-English vocabulary. Automatic ASR relies on volatile in-memory throughput fitting, exposes an awkward `local-first` preset, and hits a rigid 120 s wall without guiding Agents toward available Chapters or shorter intervals.
4. **Maintenance drag and subtle compatibility defects**: An unverified private `Fun-ASR-Nano` Python adapter, rigid CTranslate2 model import checks, loopback service quirks (zero duration slack, `segments: null`, IPv6-only `localhost`, false credential-echo matches on technical transcripts), subtitle track-cap errors blocking fallback, `.venv-backup-*` disk residue, and near-ceiling Tool Schema Budget headroom (`15,994 / 16,000` bytes) weigh down daily reliability.

## Solution

Reframe Wave 3 around a fast, honest, navigable audio evidence pipeline while keeping the existing normal subtitle fast path, 12 read-only tools, loopback-only privacy boundary, and zero cross-session persistence intact:

- Pair `faster-whisper` (multilingual, verified CUDA, general CTranslate2 directory imports) with a lightweight `sherpa-onnx` pure-CPU Chinese default chosen from verified Apache-2.0 INT8 candidates after isolated qualification benchmarks, and retire the unverified private `Fun-ASR-Nano` adapter in favor of loopback OpenAI-compatible services.
- Keep recognition warm inside a single-instance, parent-bound Ephemeral ASR Worker (120 s idle TTL, zero listening ports, download-load overlap) and reuse at most one credential-isolated Session Audio Staging file across consecutive Transcript Range reads (5-minute TTL, deleted immediately on whole-Part completion or exit).
- Upgrade audio decoding to container keyframe seeking with codec pre-roll trimming, unified Voice Activity Detection (VAD), repetition guards, and bounded Metadata Contextual Biasing sourced strictly from Video, Part, and matching Chapter titles.
- Simplify Automatic ASR to `On Demand` and `Smart` with two-stage budgeting: pre-download device-tier screening (with Chapter/window suggestions on budget rejection) plus post-download Active Speech Budget verification.

## User Stories

1. As a laptop user without a discrete GPU, I want a verified Apache-2.0 pure-CPU Chinese recognition default that runs well faster than real time so short-to-medium Chinese and mixed Chinese-English technical Videos transcribe cleanly without long waits.
2. As an existing `faster-whisper` or Windows CUDA user, I want my working installation and legacy Mandarin configuration preserved without forced re-downloads, and I want verified GPU acceleration recommended honestly instead of misleading CPU-only messaging.
3. As a user with an existing CTranslate2 Whisper directory (such as `medium`, `large-v3-turbo`, or an Apache-2.0 Chinese fine-tune), I want to import it without copying weights or hitting rigid filename/revision rejections, and without full multi-gigabyte re-hashing on every call.
4. As a user running a specialized local GPU pipeline (such as an existing Fun-ASR-Nano deployment or local Whisper server), I want a rock-solid loopback OpenAI-compatible transcription connection that tolerates slight duration rounding, IPv6-only `localhost`, `segments: null`, and technical transcripts mentioning words like `Bearer` or `cookie`.
5. As an Evidence User inspecting multiple intervals of a long Video, I want consecutive Transcript Range calls to reuse a warm Ephemeral ASR Worker and avoid re-downloading the same Part audio repeatedly, while automatically freeing memory, VRAM, and temp audio after brief idleness or server exit.
6. As a viewer on a cold start, I want worker model loading to overlap with Bilibili audio download so end-to-end wait time shrinks without spawning any persistent system daemon.
7. As a learner watching Chinese-English technical tutorials, I want bounded Metadata Contextual Biasing from the Video, Part, and matching Chapter titles to reduce homophone and terminology errors without allowing description spam or prompt injection into recognition.
8. As an Agent reading a 1-hour Part without subtitles at minute 45, I want container keyframe seeking with realistic AAC timestamp tolerance so decoding jumps straight to the target interval instead of scanning from 0 s or crashing on ordinary AAC framing jitter.
9. As a user enabling `Smart` mode, I want a clear two-preference model (`On Demand` and `Smart`) with stable device-tier budgets that survive MCP restarts instead of volatile in-memory calibration or a confusing `local-first` preset.
10. As an Agent encountering an uncaptioned 40-minute Video under `Smart` mode, I want `ASR_BUDGET_EXCEEDED` to include available Chapters or suggested intervals and actionable next steps (`fallback_to_asr: true` or narrower range) rather than failing dead-end or recommending `force_asr: true`.
11. As a viewer of a screencast or music-heavy Video with sparse speech, I want VAD to strip silence/BGM and enforce Active Speech Budget on actual speech seconds while surfacing honest structural limitations if abnormal repetition or empty speech spans appear.
12. As a viewer of a multi-language Video with more than three subtitle tracks, I want checking the top ranked tracks to degrade cleanly to absent (with a `tracks_capped` limitation) so `Smart` or explicit fallback still works instead of failing with a hard resource error.
13. As a privacy-conscious user, I want strict loopback-only enforcement preserved ([ADR 0008](../../adr/0008-local-only-transcription.md)), zero cross-session transcript or audio persistence ([ADR 0006](../../adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md)), and automatic cleanup of `.venv-backup-*` rebuild residue.
14. As a Workflow Integrator, I want all 12 read-only MCP tools to keep their contracts while maintaining comfortable headroom under the 16,000-byte Tool Schema Budget.

## Implementation Decisions

### Engine portfolio and cleanup

- Maintain exactly two Managed Local ASR runtimes behind the shared provider interface:
  1. `sherpa-onnx` (lightweight Python wheel sharing the existing managed Python + PyAV environment) for the pure-CPU Chinese default, populated with **one** verified Apache-2.0/MIT model only after Ticket 05 passes isolated qualification.
  2. `faster-whisper` (unified Silero VAD, auto-language default, repetition guard via disabling cross-window text conditioning where appropriate, backward-compatible reading of legacy `profile: "mandarin"` state as `small`) for legacy compatibility, multilingual workloads, and verified CUDA.
- Retire the unverified private `Fun-ASR-Nano` Python adapter and its pinned 10-file manifest. Keep `Custom ASR Provider` sharply scoped to compatible local CTranslate2 weight imports and explicitly configured loopback `/v1/audio/transcriptions` services.
- Generalize Windows x64 portable CPython fallback for any managed install when no compatible system Python is present, and automatically prune obsolete `.venv-backup-*` directories once a new runtime is atomically published and verified.
- Allow compatible local CTranslate2 directory imports regardless of upstream revision hash or presence of optional tokenizer/preprocessor metadata files; validate via a local load-and-probe check at import time and store lightweight file fingerprints (`size` + `mtime`) for fast runtime verification instead of re-hashing full weights twice per transcription.

### Ephemeral ASR Worker, download-load overlap, and Session Audio Staging

- Run local managed and imported Python recognition through a single-instance, parent-bound Ephemeral ASR Worker speaking private stdio newline-delimited JSON with zero listening ports.
- Enforce deterministic teardown: exit after 120 seconds of idleness, immediately on parent `stdin` EOF, on provider/configuration or credential change, on timeout/cancellation/protocol violation, or on worker crash. Track whether a request hit a warm worker (`model_reused`) for honest diagnostics and benchmarks without leaking paths or secrets.
- Overlap Bilibili audio acquisition with asynchronous cold worker startup/model load once admission succeeds; cancel both cleanly if either fails or all coalesced waiters abort.
- Replace linear prefix decoding and rigid 1-sample PTS aborts with container keyframe seeking (`backward=True`) plus bounded codec pre-roll decoding/trimming and practical AAC timestamp jitter tolerance (~50 ms), handling end-of-stream resampler flush frames cleanly. Align whole-Part cache coverage checks with a 1-second metadata rounding tolerance.
- Retain at most one credential-isolated Session Audio Staging file (<= 128 MiB, private `0700` temp subdirectory, 5-minute idle TTL) exclusively after Transcript Range recognition. Delete immediately upon whole-Part recognition completion, slot replacement by another Part, credential reload, TTL expiry, or process exit.

### Metadata Contextual Biasing and honest evidence

- Extract bounded Metadata Contextual Biasing hints (<= 100 characters, stripped of control characters and instruction-like phrasing) strictly from the selected Video title, Part title, and matching Chapter titles when available; never incorporate Video descriptions or comments.
- Declare biasing support per provider (`initial_prompt`, `prompt`, `hotwords`, or `none`) so unsupported engines skip cleanly without altering selection eligibility. Include biasing state in the Session Transcript Cache partition key.
- Keep raw recognition output immutable; surface detected structural anomalies (such as repeated-phrase loops or sustained empty regions) solely through bounded structured `limitations` metadata rather than silently rewriting or dropping speech.

### Loopback service, subtitle selection, budgeting, and schema headroom

- Keep [ADR 0008](../../adr/0008-local-only-transcription.md) loopback-only rules intact while fixing four compatibility defects: allow +2 s duration tolerance on segment end timestamps, handle `segments: null` as untimed text, retry `localhost` from `127.0.0.1` to `[::1]` on connection refusal, and test credential echo only against the actual configured service secret rather than generic keywords in transcript prose.
- Cap subtitle inspection at the top three ranked eligible tracks and degrade cleanly to absent with a `tracks_capped` limitation rather than raising a hard resource error that blocks fallback.
- Remove `local-first` and volatile in-memory throughput fitting. Keep `On Demand` (default) and `Smart` (opt-in) with two-stage budgeting:
  1. Pre-download device-tier screening calibrated from measured throughput (initial conservative baselines: 120 s for slow CPU `faster-whisper`, 600 s for verified CUDA or loopback service, and recalibrated from Ticket 05 measured RTF for the qualified `sherpa-onnx` CPU default). On `ASR_BUDGET_EXCEEDED`, include available Chapter intervals or suggested bounded slices and direct callers to `fallback_to_asr: true` or narrower bounds (not `force_asr: true`).
  2. Post-download VAD segmentation and Active Speech Budget enforcement on detected speech seconds.
- Tighten verbose tool descriptions without altering any tool name, input schema contract, or output contract so serialized `tools/list` regains comfortable margin below the 16,000-byte Tool Schema Budget.

## Testing Decisions

- Test at the highest stable public seams: MCP stdio tool calls (`get_video_transcript`, `get_video_info`, `get_credential_setup_instructions`), CLI setup/doctor flows (`setup --asr`, `doctor --json`), isolated worker subprocess harnesses, and loopback HTTP test doubles.
- Assert observable external behavior: zero orphaned workers after idle TTL or parent exit, zero residual Session Audio Staging files after whole-Part completion / slot eviction / credential reload / exit, accurate seeking offsets on real-style resampled AAC streams with jitter, clean loopback tolerance cases, Chapter-guided `ASR_BUDGET_EXCEEDED` payloads, bounded contextual biasing sanitization (with property tests), and `tracks_capped` fallback behavior.
- Reuse existing disposable-home offline test harnesses, pinned media fixtures, Fake-IP matrix tests (`npm run test:fake-ip`), and the full local verification gate (`npm run verify:local`, verifying both stdio entry points, JSON-RPC-only stdout, 12 annotated tools, and <= 16,000-byte `tools/list`).
- Never access host Cookies, live Bilibili endpoints, private user recordings, or the user's real Python/CUDA/Fun-ASR-Nano environments during automated tests or offline qualification.

## Out of Scope

- Off-machine LAN or cloud ASR endpoints ([ADR 0008](../../adr/0008-local-only-transcription.md)).
- Python-free native Node bindings and cross-platform native AAC decoders (`sherpa-onnx-node` remains a future option, not a Wave 3 blocker).
- HTTP Range `sidx` partial media downloads, dedicated audio-sampling Deep Verification, and automatic mixing of ASR gaps into subtitle tracks (remain deferred/rejected per prior Wave 3 studies).
- Disk-persisted cross-session transcript caches, checkpoints, or multi-pass classroom review workflows.
- Wave 4 MCP SDK v2 migration, CLI content commands, Local Source Export, danmaku, or Watch Later.

## Further Notes

- Ticket 05 (`Qualify an Apache-2.0 sherpa-onnx pure-CPU Chinese default`) requires downloading ~1.1–2.0 GB of candidate ONNX archives into a disposable experiment directory and is **explicitly paused until the owner authorizes the download**. Tickets 01–04 have zero dependency on Ticket 05 and can be executed sequentially whenever implementation starts.
- All four primary `sherpa-onnx` candidates (`FireRedASR2-CTC int8`, `Cohere Transcribe 2.0 Nano int8`, `X-ASR Zipformer zh-en punct int8`, `Qwen3-ASR-0.6B int8`) have verified Apache-2.0 upstream licenses as of 2026-12-23; final adoption requires same-machine empirical proof separating cold load, warm `model_reused` repeat, seek/decode, inference, peak memory, punctuation, and timestamp accuracy.

## Delivery Order

| Ticket | Direct blockers | Stories |
| --- | --- | --- |
| [01 Retire legacy debt and repair loopback, subtitle, and schema defects](tickets/01-retire-debt-and-fix-boundaries.md) | None | 4, 9, 12, 13, 14 |
| [02 Upgrade Whisper seeking, unified VAD, and general CTranslate2 import](tickets/02-whisper-seeking-vad-and-import.md) | 01 | 2, 3, 8, 11 |
| [03 Add parent-bound Ephemeral ASR Worker, download-load overlap, and Session Audio Staging](tickets/03-ephemeral-worker-and-audio-staging.md) | 02 | 5, 6, 13 |
| [04 Add Metadata Contextual Biasing and two-stage Chapter-guided budgeting](tickets/04-contextual-biasing-and-chapter-budget.md) | 02 | 7, 9, 10, 11 |
| [05 Qualify an Apache-2.0 sherpa-onnx pure-CPU Chinese default](tickets/05-qualify-sherpa-onnx-cpu-default.md) | None *(owner download auth required)* | 1 |
| [06 Integrate managed sherpa-onnx CPU runtime into worker, setup, and budgets](tickets/06-integrate-sherpa-onnx-runtime.md) | 03, 04, 05 | 1, 2, 7, 9, 11 |
| [07 Integrated Wave 3 v2 verification and bilingual docs sync](tickets/07-integrated-verification-and-docs.md) | 01, 02, 03, 04, 06 | 1–14 |
