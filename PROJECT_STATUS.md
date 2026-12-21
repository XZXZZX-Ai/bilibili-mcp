# Project Status & Cross-Agent Handoff

Last updated: 2026-12-21
Active branch: `feat/v2-polish` (branched from `master` at `7f921df` / `v1.14.7`, now synchronized with `master` at `e97fbcd` / `v1.14.8`)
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
- [x] **Wave 3 · Chinese-First & Open ASR Ecosystem** (13 tickets, offline verification complete)
  - [Ticket index](docs/specs/wave-3-local-asr/spec.md#delivery-order), [integrated evidence and compatibility](docs/specs/wave-3-local-asr/13-acceptance.md), [measurements](docs/specs/wave-3-local-asr/01-qualification.md) and [bilingual setup](docs/client-setup.md#可选-asr-语音识别模型安装).
  - Keep existing selections. For new Windows x64 Mandarin use, offer verified small with bounded speech segments and CPU INT8. Keep standard tiny, base and small with language detection, optional verified CUDA and user-owned model imports. Existing Nano environments remain experimental. Loopback services require local trust and configuration.
  - Both video tools select eligible subtitles and report verification limits. Only `get_video_transcript` can transcribe. On demand remains the default. Opt-in Smart and local first enforce a recognition budget. Whisper range recognition still downloads complete audio.
  - SenseVoice installation, partial audio transfer, audio sampling and mixing repaired gaps into subtitles are deferred. See the measured limitations below. No real Bilibili acceptance or release yet.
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

Use [the ticket index](docs/specs/wave-3-local-asr/spec.md#delivery-order) and [design](docs/specs/wave-3-local-asr/design.md). Automated checks use a disposable home and one, two or four Vitest workers. Proof files stay under `.scratch/wave-3-20261212/`. The baseline's one 5 s paste-test timeout did not reproduce alone or with four workers. No timeout was extended.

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
| 13 | [Integrated evidence](docs/specs/wave-3-local-asr/13-acceptance.md). Real CPU managed and imported trials with an offline MCP client. Corrected migration races, stale installations, cache coverage and asset identity, decoded budgets, credential echoes and public contracts. | `t13-serial-130427-proof.json`, `client-1797051022779.json`, `client-1797050674453.json`. 664 focused, 1,614 passed, 2 Windows skips, Fake-IP 130, 281 package files, both entries 12 tools / 15,934 bytes. A 10 s build hook timed out on the first run. The same 12 tests passed alone and with one worker. |

## Next Action

Collect the three V2 manual results below when the owner is available. Before any V2 release, recheck the actual release candidate. Wave 4 has not started.

## Mainline synchronization · 2026-12-21

- PR #94 for Issue #93 was merged into `master`, with credit to @zhangzhongjun in the PR and bilingual changelogs. The follow-up corrected short-link target selection, per-hop request pacing and asynchronous HTTP 205 handling. [ADR 0009](docs/adr/0009-scoped-fake-ip-compatibility.md) records the approved local-proxy trust boundary for standard Fake-IP short-link and audio connections.
- Mainline release `v1.14.8` is at `e97fbcd` and passed [Verify](https://github.com/XZXZZX-Ai/bilibili-mcp/actions/runs/50743788055) and [trusted npm publishing](https://github.com/XZXZZX-Ai/bilibili-mcp/actions/runs/50745252597). The [GitHub Release](https://github.com/XZXZZX-Ai/bilibili-mcp/releases/tag/v1.14.8), exact npm package and Official MCP Registry version `1.14.8` are public. Registry status is `active` and `isLatest=true`.
- On Windows with FlClash Fake-IP enabled and no `+.bilivideo.com`, `+.bilivideo.cn`, or `+.b23.tv` exception, the public short link resolved to `BV1dkmozoEai` through actual MCP stdio. The selected audio path returned HTTP 200 through a standard Fake-IP mapping, downloaded 1,740,503 bytes and cleaned its temporary audio. No model inference was executed in this check. The owner chose to keep the configuration without the two media exceptions.
- V2 synchronization preserves ASR progress and all Wave 3 behavior. The short-link HTTP 412 cooldown has its own endpoint family; generated tracking-parameter and redirect controls are covered by property tests. Independently verified on Windows: 182 focused tests, 65 Vitest files / 1,652 passed and 2 platform skips, TypeScript build, 285 package files, 166 Fake-IP tests, and both isolated stdio entry points with 12 annotated tools / 15,994 bytes (16,000-byte ceiling). Dated sanitized proofs remain in `.scratch/pr94-delivery-20261221-135919/`. V2 live checklist remains open and unrelated Wave 4 has not begun.
- The initial V2 [Linux CI](https://github.com/XZXZZX-Ai/bilibili-mcp/actions/runs/50747029754) passed the three Fake-IP matrix jobs but exposed outdated POSIX test assertions for process-group termination and the hidden Cookie paste prompt. Both failures reproduced on the original `36f3bae` baseline in isolated WSL Ubuntu 24.04. With the corrected assertions, both original failures and all 55 focused Linux tests passed. The local WSL full run passed 64 suites / 1,635 tests; the remaining smoke hook exceeded its existing 10-second build limit (isolated successful build took 12.576 s). Direct Linux package and stdio runtime verification passed without increasing the hook timeout. All tests and behavior are retained in the remote verification workflow.

## Release Gate (Always Manual)

- Local commits on `feat/v2-polish` are authorized per verified slice.
- On 2026-12-12 the owner deferred all three [live checks](docs/agents/verify.md#4-pre-release-5-minute-manual-human-checklist-live-bilibili-boundary), then explicitly authorized committing and pushing Wave 3 to `origin/feat/v2-polish` after offline acceptance. This one branch delivery does not establish live acceptance or authorize a PR, tag, merge or release.
- On 2026-12-21 the owner authorized the mainline v1.14.8 release, official Registry update, and synchronization into `feat/v2-polish`. V2-to-master merge or V2 publication remains a separate future decision.
- Pending before release are QR login with preview and hidden paste, live login verification, Chinese guidance and source links in a real client, and progress plus temporary-file cleanup for a short Part without captions. Record these as three checklist items without sensitive details.
