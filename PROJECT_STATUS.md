# Project Status & Cross-Agent Handoff

Last updated: 2026-12-12
Active branch: `feat/v2-polish` (branched from `master` at `7f921df` / `v1.14.7`)
Active tracker: `docs/specs/` (local Markdown per [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md))

## Current State

- **Completed baseline**:
  - Synced `master` to upstream `v1.14.7` (`7f921df`, including Harness retirement `1d900a0`, `setup` menu echo fix `eeeacad`, and PyAV constraint `7f921df`).
  - Removed all 10 legacy merged Codex worktrees and cleaned stale project skill links across `.agents/`, `.claude/`, and `.codex/`.
  - Mounted the curated 17-skill Matt + pstack active roster via `smt` across `agy`, `claude`, and `codex`.
  - Updated [CONTEXT.md](CONTEXT.md) (`ASR Transcript`, `Managed Local ASR`, `Custom ASR Provider`, `Local Readiness Check`, `Live Session Verification`, `Credential Shadowing`, `ASR Preflight`, `Tool Schema Budget`, `Session Transcript Cache`, `Upstream Risk Cooldown`) and recorded [ADR 0004](docs/adr/0004-lean-runtime-agnostic-workflow.md), [ADR 0005](docs/adr/0005-chinese-first-open-asr-providers.md), [ADR 0006](docs/adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md), and [ADR 0007](docs/adr/0007-three-layer-upstream-risk-protection.md).
  - Established [AGENTS.md](AGENTS.md), [CODING_STANDARDS.md](CODING_STANDARDS.md), and Wave 0 isolated runtime verification (`scripts/verify-runtime.mjs` + [docs/agents/verify.md](docs/agents/verify.md)).

## Settled 4-Wave Roadmap (`feat/v2-polish`)

- [x] **Wave 0 · Lean Workflow & Offline Runtime Verification Baseline**
  - `AGENTS.md`, `CODING_STANDARDS.md`, `CONTEXT.md`, ADRs `0004–0006`, `scripts/verify-runtime.mjs`, `docs/agents/verify.md`, `.claude/skills/verify/SKILL.md`.
- [x] **Wave 1 · Onboarding & Guidance Overhaul** *(Completed & offline-verified on `feat/v2-polish`: Tickets 01–07 done, `npm run verify:local` 54 files / 1,454 tests + `npm run test:fake-ip` 124 tests + `.scratch/verify-proof-wave1.json` passed; 5-minute pre-release manual checklist remains before any push/publish.)*
  - QR-first `setup` with `global_config` hot reload, zero-port QR browser preview, and hidden manual Cookie paste with recovery.
  - Standalone `setup --asr` with automatic device selection, read-only ASR Preflight, installation progress, China-direct mirrors, HTTP `Range` resume, and official SHA-256 verification.
  - State-aware `SUBTITLE_UNAVAILABLE`, credential and ASR diagnostics, bilingual public docs, and local root cleanup/archiving.
- [x] **Wave 2 · Daily Agent Efficiency & Resilience** *(Completed and offline-verified on `feat/v2-polish`. Tickets 01–06 are complete under `docs/specs/wave-2-efficiency/`.)*
  - All 12 tools carry read-only `ToolAnnotations`. Both stdio entry points report 15,934 bytes (about 3,984 tokens), down from 25,738 bytes (about 6,435 tokens), a 38.09% byte reduction. The default 16,000-byte gate verifies the catalog and annotation hints.
  - Bridge full-stage ASR progress (audio download → model load → streaming NDJSON segments) to throttled, monotonic, redacted MCP `notifications/progress` when `_meta.progressToken` is supplied.
  - Shared raw-segment **Session Transcript Cache** (8 MiB / 32 Parts / 30m TTL / LRU / credential-partitioned / memory-only / no negative caching, including successful ASR) shared with `get_video_info`, plus same-Part Singleflight coalescing with reference-counted cancellation.
  - Three-layer `-352`/412 anti-abuse protection (silent single-retry `buvid`/WBI refresh + existing 412 fallback; `retryable: false` dedicated `UPSTREAM_RISK_CONTROL` error on unrecovered failure; per-endpoint-family 15s→30s cap cooldown only after 2 consecutive unrecovered failures within 60s, resetting immediately on credential reload).
  - Dev-only `fast-check` property tests (bounded fast budget) covering 5 pure parsing/security boundaries: BVID/URL extraction, media URL/SSRF validation, pagination cursor tamper resistance, transcript slicing/search, and ASR NDJSON parsing/redaction.
- [ ] **Wave 3 · Chinese-First & Open ASR Ecosystem**
  - [Specification and ticket index](docs/specs/wave-3-local-asr/spec.md#delivery-order) registered. Work is in progress. See the dated evidence below. Scope covers missing-subtitle fallback and explicit transcription even with subtitles. Tickets 01, 11 and 12 are evidence tasks. No new default has qualified yet.
  - Serve beginners, CPU-only laptop users, NVIDIA users and advanced users with existing local models or inference services. Retain `faster-whisper` compatibility. Choose a balanced Chinese default per supported hardware profile. Prioritize setup without manual dependency configuration. Prefer Python-free delivery when practical and allow a managed runtime.
  - Official defaults require usable Chinese text and speech segment timing or better. Distinguish word/character alignment, speech segments, fixed windows and untimed text for imports. Report actual precision and limit navigation accordingly.
  - Compare shortlisted configurations with the existing baseline on a few permitted samples before freezing defaults. No dedicated corpus or exhaustive ranking planned. The official shortlist remains open.
  - Maintain three support tiers. Official recommendations include managed installation and repair. Compatible imports get format and capability checks without requiring a managed download. User-managed local environments and services use validated adapters. Removing a recommendation must preserve installed models and working configurations.
  - Offer skippable ASR setup during onboarding, standalone `setup --asr` and guidance when subtitles are unavailable. Show a hardware-based recommendation first, then choices by user goal, then advanced model settings.
  - Base device recommendations on the model and hardware together. Recommend GPU when acceleration is ready and measurements show a substantial speedup for that combination.
  - When setup detects an NVIDIA GPU but recommends CPU for a lightweight Chinese model, show “💡 已检测到 NVIDIA 显卡。轻量中文模型在 CPU 上也能高效运行，使用 CPU 可为其他任务保留显卡资源。” Append “你也可以选择 GPU 加速。” only when GPU acceleration is available for the selected model and device.
  - Reuse of compatible user-owned models without downloading the weights again is required. Discover models in known locations or accept a user-selected directory. Validate compatibility before recommending reuse. Unlink imported models without deleting files. Support existing Python environments through controlled adapters, starting with FunASR. Leave user environments intact.
  - For range requests, prioritize recognizing only the requested interval with necessary context after full download. Evaluate partial downloads separately. Keep original timestamps and distinguish partial results from full transcripts in cache.
  - Provide one local management menu for installation, switching, import, testing, diagnostics, repair and removal.
  - Support explicitly configured loopback services under [ADR 0008](docs/adr/0008-local-only-transcription.md). Exclude LAN and cloud transcription.
  - Preserve on-demand transcription for existing users. Recommend Smart to new users only with explicit opt-in. Smart uses available subtitles and starts local recognition within budget only after confirming no usable eligible track remains. Suspicion alone never triggers audio work. Offer local transcription first as the third preset and keep source preferences in advanced settings.
  - Estimate automatic transcription cost using measured device/model speed and the audio duration actually processed. Fall back to a duration limit without a reliable estimate. Require confirmation above the user's budget and always enforce hard limits. Thresholds remain open.
  - Within the user's language preferences, prefer human tracks, check basic integrity and try eligible alternatives before transcription. When evidence is inconclusive, return usable subtitles with checks performed and limits. Do not serve known-invalid tracks or treat request failures as missing subtitles.
  - Standard verification (including Smart) uses subtitles and metadata without waiting for audio checks. Deep verification via local audio sampling is an optional candidate requiring an explicit request. Investigate selective gap repair versus full transcription based on evidence, authorization and cost. Preserve per-segment provenance if combining sources. Measure first-result latency and download volume.
- [ ] **Wave 4 · MCP SDK v2 & Dual-Mode CLI/Skill**
  - 4A: migrate to `@modelcontextprotocol/server@2.5+` dual-era stdio before v1.x maintenance ends (~late Jan 2027).
  - 4B: evaluate optional read-only CLI content commands, provenance-rich Local Source Export (Markdown/JSON), thin companion Skill, and optional compact danmaku / Watch Later.

## Wave 2 Offline Evidence

- `npm run verify:local` passed with 57 Vitest files, 1,482 passed tests, and 2 existing platform/runtime skips. TypeScript build, the npm package allowlist, and both isolated stdio handshakes passed. `npm run test:fake-ip` passed 128 tests across 3 files.
- Runtime proof is at `.scratch/verify-proof-wave2.json`. The pre-edit baseline is at `.scratch/verify-proof-wave2-baseline.json`.
- Run `node scripts/benchmark-transcript-cache.mjs` after building to reproduce the synthetic transcript timings. The offline fixture contains 2,000 subtitle segments and uses the default 500 ms request start interval. With warmed bootstrap caches, each series alternated eight cache misses and eight hits. Successful misses used three fixture requests and hits used zero. The timed region includes request admission, decoding and formatting. Timing samples are at `.scratch/benchmark-transcript-cache-wave2-2026-12-11.json`.

| Operation | Miss median (range), ms | Hit median (range), ms |
| --- | ---: | ---: |
| Timestamped range slice | 1,496.91 (1,491.48–1,509.00) | 0.47 (0.24–0.71) |
| Keyword search within range | 1,502.84 (1,486.61–1,529.68) | 0.48 (0.31–0.76) |

A separate CPU profile spent 2,833 of 2,976 samples idle. The fixture logged about 997 ms between the first and last miss requests, so the default admission interval dominated the observed misses. These measurements describe rapid repeated calls against the synthetic fixture on Windows and Node.js v26.12.1.

## Wave 3 evidence · 2026-12-12

Use [the ticket index](docs/specs/wave-3-local-asr/spec.md#delivery-order) and [design](docs/specs/wave-3-local-asr/design.md). Automated checks use a disposable home and two or four Vitest workers. Proof files stay under `.scratch/wave-3-20261212/`. The baseline's one 5 s paste-test timeout did not reproduce alone or with four workers. No timeout was extended.

| Ticket | Verified result | Local checks |
| --- | --- | --- |
| 02 | Same-Part provider isolation, v1 migration with concurrent readers, device changes, process exit and cleanup. | 1,494 passed, 2 skipped. Fake-IP 128. Build, package and both stdio entries passed. 12 tools, 15,934 bytes. `t02-recheck-100742-proof.json`. |
| 04 | Management, verified imports and switches, repair rollback and asset protection. Real small snapshot verified in its physical directory, zero fetches. | 1,507 passed, 2 skipped. Fake-IP 128. Build, package, 12 tools on both entries, 15,934 bytes. `t04c-102959-proof.json`. |
| 05 | Explicit trust, pinned Nano originals, fixed windows, no exact navigation. Real interpreter with offline package doubles. Local 10-file set matched the upstream snapshot. | 1,512 passed, 2 skipped. Fake-IP 128. Both entry points 15,934 bytes. `t05b-103854-proof.json`. |
| 06 | Explicit local-only service setup, loopback HTTP doubles for IPv4/IPv6 and pinned localhost, streamed multipart, redirect rejection, redaction, cache partition and untimed text. | 1,518 passed, 2 skipped. Fake-IP 128. Both entries 15,934 bytes. `t06b-104637-proof.json`. |
| 08 | Ranked eligible tracks, three distinct addresses at most, uncertainty and rejection evidence. Healthy fixture misses still used three requests and hits used zero in all five pairs. | 1,536 passed, 2 skipped. Fake-IP 128. Both entries 15,934 bytes. `t08b-105343-proof.json`. |
| 04–06 review | Reproduced and blocked stale provider uploads, model changes, split credentials, unsafe POSIX selection permissions, uncancelled management probes and optional external program launches. | 314 focused tests, 1,542 passed, 2 skipped. Fake-IP 128. Both entries 15,934 bytes. `provider-boundaries-110849-proof.json`. |
| 01 | [Qualification](docs/specs/wave-3-local-asr/01-qualification.md) supports small with bounded Mandarin on Windows x64 CPU. SenseVoice deferred on weight terms. Separate Nano GPU attempt failed. | 25 cold trials, 5 warm pairs, silence and 4 longer CPU trials. Synthetic audio only. `profiles-110424.json`. 15/16 starts under 7 s for bounded Mandarin. Reviewed measured DLL terms and portable Python SHA. |
| 03 | Verified Windows x64 portable installation and CPU recognition with local small artifacts. Short 18.941 s, long 82.382 s and 16/16 starts after the pause fix. Repaired deep Windows staging and provider recovery. | `t03b-113126-proof.json` 1,551 passed, 2 skipped. Fake-IP 128. Both entries 15,934 bytes. One 10 s build hook timeout during concurrent CPU work passed separately (12/12) and in this full run without a timeout increase. |
| 07 | Setup keeps working selections, offers v1 or imported reuse, estimates space and distinguishes a GPU detected on Windows from verified acceleration. Reprobe before switching. Preserve a local backup on failed restoration. | `t07c-115143-proof.json` 1,569 passed, 2 skipped, Fake-IP 128, 12 tools, 15,934 bytes. Four prior timeouts passed in a 15-test isolated replay and in the full two-worker suite at unchanged thresholds. Real detector matched NVIDIA after scoping ProgramFiles to that probe. |
| 09 | Opt-in Smart and local first via setup `p`. Distinct omitted vs refused flags, per-device budget with 120 s deadline, separate live jobs by permission, no cached ASR bypass in Smart. | `t09c-120614-proof.json` 1,582 passed, 2 skipped. Fake-IP 128. 15,962 bytes, 12 tools. Smart synthetic 2,000 cues, four rounds each. Range miss/hit 1,502.47/3.08 ms, search 1,492.12/3.66 ms. Requests 3/0 in both. Prior timeouts on build and three installer tests. All 236 installer and Mandarin cases passed with file timing in fresh temp, full rerun passed at original limits. Cause of the variation unconfirmed. |
| 10 | [Whisper ranges](docs/specs/wave-3-local-asr/design.md#ticket-10--recognition-on-the-part-timeline) after full download, per-side context up to 5 s. A 300 s interval in a 7,200 s fixture reached recognition as 310 s. Two Windows CPU trials found all three synthetic starts in the requested 23 s. | `t10-122030-proof.json` 1,598 passed, 2 skipped. Fake-IP 130. Both entries 15,962 bytes, 12 tools. 286 focused tests. Reject discontinuous timestamps or missing requested audio. |
| 11 | [Partial downloads deferred](docs/specs/wave-3-local-asr/11-range-download.md). Correct preroll matched all 275,888 samples. Direct seek differed on 1,021. Two fixture GETs used 127,025 bytes vs 1,098,265 in one. | 28 controlled failure cases. `fragment-1797049449604.json`, `costs-1797049464181.json`, `t11-122436-proof.json`. 1,598 passed, 2 skipped, Fake-IP 130. No live CDN or TLS handshake. |
| 12 | [Defer sampling and assisted repair, reject automatic mixing](docs/specs/wave-3-local-asr/12-verification-and-repair.md). Correct translation flagged, subtle and unsampled errors missed. 610 vs 5,400 s counted with identical 25,876,002-byte copies. | `controls-1797049742796415500.json`, `gap-1797049783468.json`, `caveat-123023.json`, `t12-123046-proof.json`. 1,598 passed, 2 skipped. Fake-IP 130. No real lecture inference. |

## Next Action

13 integrated acceptance, final security review, bilingual guidance and branch verification. Require human evidence per the gate below. No change to the known real Nano limitation.

## Release Gate (Always Manual)

- Local commits on `feat/v2-polish` are authorized per verified slice.
- The Wave 3 development prompt authorizes one push to `origin/feat/v2-polish` after all tickets pass and the [manual checklist](docs/agents/verify.md#4-pre-release-5-minute-manual-human-checklist-live-bilibili-boundary) has human evidence. PRs, tags, merges and publication remain unauthorized.
