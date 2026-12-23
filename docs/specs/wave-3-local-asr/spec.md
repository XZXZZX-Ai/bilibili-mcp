# Wave 3 Specification: Chinese-first local transcription

- **Triage Label:** `done` (historical baseline; refined by [Wave 3 v2 ASR pipeline spec](../wave-3-asr-pipeline-v2/spec.md) and [ADR 0010](../../adr/0010-ephemeral-asr-worker-and-cpu-chinese-pipeline.md) on 2026-12-23)
- **Target Branch:** `feat/v2-polish`
- **Scope:** Approved product decisions and work breakdown, 2026-12-12. See [measured decisions](01-qualification.md) and [integrated offline acceptance](13-acceptance.md) for the implemented scope and pending live checks.
- **Authority:** [Domain terms](../../../CONTEXT.md), [standards](../../../CODING_STANDARDS.md), [navigation](../../adr/0001-navigable-transcript-interface.md), [providers](../../adr/0005-chinese-first-open-asr-providers.md), [cache](../../adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md), [upstream errors](../../adr/0007-three-layer-upstream-risk-protection.md), [local processing](../../adr/0008-local-only-transcription.md).

## Problem Statement

A learner needs a usable transcript even when a Part has no subtitles, or when they want to check the spoken words directly. A laptop user should not need to choose a Python environment or understand model formats. Experienced users may already have suitable weights, an accelerated runtime or a local service. At the start of this wave, a short time-range request could trigger recognition of the entire Part. Extra verification can also slow down the common case where subtitles suffice.

## Solution

Keep the existing subtitle path fast. Offer local automatic speech recognition (ASR) through a skippable setup recommendation, a standalone manager and explicit transcript requests. Let users opt into automatic behavior with a budget. Preserve the selected Part, evidence source and usable timing across providers. Keep recognition on the user's machine.

## User Stories

1. As a beginner, I want one recommendation and a skip option so I can finish setup without learning model names.
2. As a returning user, I want my working faster-whisper installation and explicit-call behavior preserved so an upgrade does not initiate downloads or background work.
3. As a CPU laptop user, I want useful Chinese and mixed Chinese-English transcripts so I can follow technical courses without a GPU.
4. As an NVIDIA user, I want to understand the device recommendation and override it so I can trade speed for available GPU resources.
5. As a model owner, I want discovery and manual import so I can reuse compatible weights without another download.
6. As a FunASR user, I want to use my existing Python environment and original weights so I can keep other applications working.
7. As a local service operator, I want an explicitly configured loopback connection so an already loaded model can serve requests locally.
8. As a user managing storage, I want to test, switch, repair and remove installations so I can reclaim space without losing imported files.
9. As a viewer, I want working subtitles immediately so optional audio checks do not delay normal reading.
10. As a bilingual viewer, I want eligible alternative tracks tried when one fails integrity checks so I can avoid unnecessary recognition.
11. As an agent, I want distinct absence, uncertainty and retrieval failures so I can explain when a result needs checking.
12. As a user, I want explicit recognition even with subtitles so I can check a quotation against the audio.
13. As a user enabling Smart, I want bounded automatic fallback so an unattended request cannot silently exceed my budget.
14. As a researcher, I want a short interval recognized on its original timeline so search results lead back to the correct Part.
15. As a reader, I want the precision and source of each result so rough windows cannot masquerade as exact speech boundaries.
16. As a caller, I want safe progress, cancellation and repeat queries so changing models or accounts never returns another request's evidence.
17. As a privacy-conscious user, I want external processing excluded so configuring transcription never grants a cloud service access to the audio.
18. As a maintainer, I want measured decisions on partial downloads, sampling and gap repair so complexity only grows where it helps users.

## Implementation Decisions

### Setup, selection and ownership

Keep the command-line interface (CLI) and Model Context Protocol (MCP) as thin callers of shared behavior. Only local setup may install, change providers, choose policies or configure credentials. Keep `setup --asr`, a skippable onboarding step, actionable missing-subtitle guidance and a read-only `doctor --json`. Do not change non-interactive commands into prompts.

Preserve a working configuration. Otherwise offer reuse of verified compatible resources before a new download. Show the recommendation, reason, device, actual download and disk estimates when known, then alternatives by goal (speed, accuracy, language), then advanced settings. Check platform, disk, memory, device and runtime readiness. Respect explicit device preferences. Recommend GPU when ready and a meaningful speedup is supported for that combination. A detected card alone never triggers GPU dependencies. When CPU is recommended for a suitable lightweight Chinese model on an NVIDIA machine, use:

> 💡 已检测到 NVIDIA 显卡。轻量中文模型在 CPU 上也能高效运行，使用 CPU 可为其他任务保留显卡资源。

Append “你也可以选择 GPU 加速。” only when available. Do not promise performance from a CPU name.

| Support tier | Responsible for | Removal |
| --- | --- | --- |
| Official recommendation | Verified install, integrity, diagnostics, repair and upgrade | Explicitly remove only owned assets |
| Compatible import | Known format, file and capability checks, no weight download | Unlink only |
| User-managed environment or service | Controlled adapter, readiness and response validation | Disconnect only |

Keep the official catalog small. Add a recommendation only for demonstrated unmet needs. Demotion preserves installed identities and usable configurations. Prefer no manual environment work. Explore Python-free installation and allow a managed runtime when simpler or more reliable. Reuse existing preflight, verified downloads, safe staging and recovery. Never execute arbitrary discovered code during discovery.

### Provider choice and evidence

First evaluate sherpa-onnx with SenseVoiceSmall INT8 and voice activity detection against faster-whisper small. This orders investigation only. Verify rights for actual weights, conversions, runtime and decoder separately. Test compressed MP4/M4A audio through decoding, segmentation and timestamp generation. A WAV demo alone cannot qualify a provider. Consider alternatives such as Fun-ASR-Nano, Qwen3-ASR, FireRedASR2, Paraformer, Cohere Transcribe Nano, VibeVoice-ASR-BitNet and whisper.cpp only where they address an unmet need. Avoid a leaderboard. Retain the current default until a candidate passes. An inconclusive study may close as evidence but cannot authorize a new default.

Use a shared Part-to-transcript path with a controlled adapter for each distinct runtime. Preserve the existing provider through the same public calls before adding another. Normalize timed evidence, declared capabilities, cancellation, progress and bounded errors. Imported FunASR environments must support compatible original weights without conversion or reinstall. Do not assume that equal model names imply interchangeable formats.

Only allow explicitly configured loopback transcription via the OpenAI-compatible `/v1/audio/transcriptions` interface. Restrict destinations to loopback even on redirects, reject proxy escape and never attach Bilibili credentials. Explain that local services can forward audio and the user must trust their local-only behavior. No cloud, LAN, arbitrary scripts or agent-selected endpoints. Keep endpoint secrets, full paths, media URLs and transcript text out of diagnostics.

### Selection and cost

Apply presets to `get_video_transcript`. Keep `get_video_info` subtitle/description-only. Existing callers retain on-demand defaults. Preserve explicit `force_asr` bypass, `fallback_to_asr`, `exclude_ai_subtitles`, language selection and the existing narrow `fallback_to_description` rules. Preserve a caller's explicit refusal of fallback. Distinguish omitted inputs from explicit false when applying local preferences. No request may relax hard limits.

| Local preset | Behavior without an explicit override |
| --- | --- |
| On demand | Read eligible subtitles. No implicit audio work. |
| Smart (recommended, opt-in) | Use usable subtitles immediately. Only confirmed absence of eligible usable tracks permits automatic recognition within budget. |
| Local transcription first | Prefer authorized local recognition even with subtitles. Automatic work remains budgeted. |

Within language preferences prefer Human Subtitles, respect explicit track requests and exclusions, and try bounded eligible alternatives on confirmed emptiness or integrity rejection. Stop at the first usable track. Preserve AI double-read stability, duration and language checks. Basic checks also apply to human tracks. Silence or sparse cues alone do not establish loss. Return usable uncertain evidence with checks and limitations. Never return rejected text. Authentication, timeout, transport, parsing and upstream risk failures remain errors. No audio work solely for suspicion.

Standard Verification adds no audio wait or background verification. Deep Verification requires a separate explicit request if later approved. Estimate automatic work from measured device/model throughput and actual processing duration including context. Fall back to a duration cap without reliable measurements. Above budget, return actionable choices for explicit confirmation, a shorter range or metadata. Do not wait on stdin. Define and fixture-test thresholds before enabling Smart. Preserve fixed process ceilings including 7,200 seconds per Part and 128 MiB audio. No product telemetry.

### Navigation, compatibility and isolation

Keep the 12 read-only tools, existing names, backward-compatible success text and equivalent structured content. Preserve `subtitle`, `ai_subtitle`, `asr` and description semantics. Add only bounded provenance and honest timing information as needed. Official defaults need speech segments or finer timing. Imports may provide word/character alignment, speech segments, fixed windows or untimed text. Clearly label coarse results. Never invent timestamps, precise links or matches. Explain unsupported operations and offer a compatible alternative.

Download the complete audio first where necessary. For a Transcript Range recognize only the requested interval plus bounded context, restore Part-relative offsets and filter by existing inclusive overlap before literal search and context selection. Preserve one-sided bounds. No-match results never trigger whole-Part retranscription. Do not silently expand work for providers that cannot handle ranges.

Keep the Session Transcript Cache memory-only, bounded (8 MiB, 32 Parts, 30 minutes), credential-isolated and free of negative entries. Distinguish provider/configuration, language, exclusions and coverage. Only reuse sufficient compatible coverage. A partial result cannot satisfy a whole-Part request. Preserve shared work with independent cancellation, redacted monotonic progress when requested, temporary audio cleanup and pinned HTTPS validation at every Bilibili media hop.

## Testing Decisions

Use the public CLI and tool calls as primary observations. Extend existing isolated setup, subtitle-integrity, ASR subprocess, pinned media, progress and cache tests. Use disposable homes, fixture transports, controlled child processes and local service doubles. Verify observable output, absence of unnecessary requests, resource ownership and cleanup on failure. Use bounded property tests for new parsers, ranges, redaction and cache invariants. Never consult host Cookies, live Bilibili, user installations or real models in automated checks.

Each implementation slice follows the repository review and [offline verification gates](../../agents/verify.md), including both stdio entries, JSON-RPC-only stdout and the 16,000-byte tool catalog ceiling. Run the Fake-IP matrix for media and network changes. Separately document permitted manual trials with dated evidence, identical inputs and cold/warm conditions. Report recognition time separately from download, decoding and total latency. No real sample, machine change or release is authorized by this plan.

## Out of Scope

Cloud/LAN transcription, persistent transcripts, unbounded background work, arbitrary user scripts, automatic model changes through MCP, a dedicated benchmark corpus, speaker diarization, the SDK migration and Wave 4 content commands. Partial downloads, Deep Verification and mixed-source repair receive feasibility decisions only. Shipping any of them requires separate scope approval.

## Further Notes

The earlier goals of one-choice setup, five minutes per hour of audio, 90% smaller downloads, no redundant weights and unchanged normal subtitle cost guide comparisons. Numerical aspirations are not release gates. Interrupted download recovery stays supported. Cross-session transcription recovery conflicts with memory-only storage and remains deferred pending a separate privacy decision. [Ticket index](#delivery-order) follows. Work sequentially on the active branch. A ready label does not clear blockers.

## Delivery Order

| Ticket | Direct blockers | Stories |
| --- | --- | --- |
| [01 Qualify a Chinese laptop profile](tickets/01-qualify-chinese-default.md) | None | 1, 3, 4 |
| [02 Keep existing installations working across provider changes](tickets/02-preserve-existing-asr.md) | None | 2, 12, 15, 16 |
| [03 Install and transcribe with the qualified Chinese profile](tickets/03-managed-chinese.md) | 01, 02 | 1, 3, 12, 15 |
| [04 Discover, import and manage compatible models](tickets/04-model-management.md) | 02 | 2, 5, 8 |
| [05 Reuse an existing FunASR Python environment](tickets/05-funasr-environment.md) | 04 | 5, 6, 15, 16 |
| [06 Connect a trusted local transcription service](tickets/06-loopback-service.md) | 02 | 7, 15, 17 |
| [07 Recommend an installation and device without surprises](tickets/07-onboarding-device.md) | 03, 04 | 1, 2, 3, 4, 5, 8 |
| [08 Select usable subtitles without an audio delay](tickets/08-subtitle-selection.md) | None | 9, 10, 11 |
| [09 Authorize automatic transcription within a local budget](tickets/09-presets-budget.md) | 02, 08 | 2, 9, 11, 12, 13 |
| [10 Recognize just the requested interval after full download](tickets/10-range-recognition.md) | 02 | 13, 14, 15, 16 |
| [11 Determine when partial downloads are reliable](tickets/11-range-download-study.md) | 10 | 14, 18 |
| [12 Evaluate optional audio checks and selective gap repair](tickets/12-verification-study.md) | 08, 10 | 9, 11, 15, 18 |
| [13 Verify the integrated experience and publish bilingual guidance locally](tickets/13-integrated-acceptance.md) | 05, 06, 07, 09, 11, 12 | 1–18 |
