# Project Status & Cross-Agent Handoff

Last updated: 2026-12-11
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
- [ ] **Wave 2 · Daily Agent Efficiency & Resilience** *(Spec and Tickets 01–06 drafted and `ready-for-agent` under `docs/specs/wave-2-efficiency/`; aligned with `CONTEXT.md`, `ROADMAP.md`, and ADRs `0006–0007`.)*
  - `ToolAnnotations` on all 12 tools (`openWorldHint: false` for local-only setup instructions, `true` for network tools); shrink `tools/list` serialized payload from 25,738 bytes to `<= 16,000` bytes (~4,000 tokens, target ~13.5–14.5 KB, default gate in `verify:runtime`) by trimming redundant `get_bilibili_creator_content.outputSchema` negation matrices and tightening descriptions with zero runtime payload breakage.
  - Bridge full-stage ASR progress (audio download → model load → streaming NDJSON segments) to throttled, monotonic, redacted MCP `notifications/progress` when `_meta.progressToken` is supplied.
  - Shared raw-segment **Session Transcript Cache** (8 MiB / 32 Parts / 30m TTL / LRU / credential-partitioned / memory-only / no negative caching, including successful ASR) shared with `get_video_info`, plus same-Part Singleflight coalescing with reference-counted cancellation.
  - Three-layer `-352`/412 anti-abuse protection (silent single-retry `buvid`/WBI refresh + existing 412 fallback; `retryable: false` dedicated `UPSTREAM_RISK_CONTROL` error on unrecovered failure; per-endpoint-family 15s→30s cap cooldown only after 2 consecutive unrecovered failures within 60s, resetting immediately on credential reload).
  - Dev-only `fast-check` property tests (bounded fast budget) covering 5 pure parsing/security boundaries: BVID/URL extraction, media URL/SSRF validation, pagination cursor tamper resistance, transcript slicing/search, and ASR NDJSON parsing/redaction.
- [ ] **Wave 3 · Chinese-First & Open ASR Ecosystem**
  - Add `sherpa-onnx` (`SenseVoiceSmall int8` + VAD Chinese default; optional `FireRedASR2`, `Qwen3-ASR-0.6B`), retain `faster-whisper`; support existing local model reuse and localhost-default OpenAI-compatible `/v1/audio/transcriptions` providers (never mutable via MCP).
- [ ] **Wave 4 · MCP SDK v2 & Dual-Mode CLI/Skill**
  - 4A: migrate to `@modelcontextprotocol/server@2.5+` dual-era stdio before v1.x maintenance ends (~late Jan 2027).
  - 4B: evaluate optional read-only CLI content commands, provenance-rich Local Source Export (Markdown/JSON), thin companion Skill, and optional compact danmaku / Watch Later.

## Next Action

Execute Wave 2 vertical-slice tickets (`01` → `06`) sequentially on `feat/v2-polish` per `docs/specs/wave-2-efficiency/spec.md` and `docs/specs/wave-2-efficiency/tickets/`, committing each verified slice locally after passing `npm run verify:local`.

## Release Gate (Always Manual)

- Local commits on `feat/v2-polish` are authorized per verified slice.
- `git push`, PR creation, tagging, and npm publishing require explicit user approval **after** completing the [pre-release 5-minute manual checklist](docs/agents/verify.md#4-pre-release-5-minute-manual-human-checklist-live-bilibili-boundary) (real Bilibili QR login, manual Cookie paste, and live Chinese ASR verification).
