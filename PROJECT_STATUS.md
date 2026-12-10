# Project Status & Cross-Agent Handoff

Last updated: 2026-12-10
Active branch: `feat/v2-polish` (branched from `master` at `7f921df` / `v1.14.7`)
Active tracker: `docs/specs/` (local Markdown per [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md))

## Current State

- **Completed baseline**:
  - Synced `master` to upstream `v1.14.7` (`7f921df`, including Harness retirement `1d900a0`, `setup` menu echo fix `eeeacad`, and PyAV constraint `7f921df`).
  - Removed all 10 legacy merged Codex worktrees and cleaned stale project skill links across `.agents/`, `.claude/`, and `.codex/`.
  - Mounted the curated 17-skill Matt + pstack active roster via `smt` across `agy`, `claude`, and `codex`.
  - Updated [CONTEXT.md](CONTEXT.md) (`ASR Transcript`, `Managed Local ASR`, `Custom ASR Provider`) and recorded [ADR 0004](docs/adr/0004-lean-runtime-agnostic-workflow.md), [ADR 0005](docs/adr/0005-chinese-first-open-asr-providers.md), and [ADR 0006](docs/adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md).
  - Established [AGENTS.md](AGENTS.md), [CODING_STANDARDS.md](CODING_STANDARDS.md), and Wave 0 isolated runtime verification (`scripts/verify-runtime.mjs` + [docs/agents/verify.md](docs/agents/verify.md)).

## Settled 4-Wave Roadmap (`feat/v2-polish`)

- [x] **Wave 0 · Lean Workflow & Offline Runtime Verification Baseline**
  - `AGENTS.md`, `CODING_STANDARDS.md`, `CONTEXT.md`, ADRs `0004–0006`, `scripts/verify-runtime.mjs`, `docs/agents/verify.md`, `.claude/skills/verify/SKILL.md`.
- [ ] **Wave 1 · Onboarding & Guidance Overhaul** *(Next)*
  - QR-first `setup` guidance across all MCP errors/tools; terminal QR + `b` high-res local temp HTML preview (zero port, auto-deleted); plain-language manual Cookie 3-step guide + tolerant paste (full Cookie / cURL / 3-field) with retry/switch to QR; simplified ASR setup (auto CPU/GPU default, Python/disk preflight, staged download heartbeat, `HF_ENDPOINT` opt-in hint, `setup --asr`); state-aware `SUBTITLE_UNAVAILABLE` & `check_bilibili_credentials` (`shadowed_sources` + `asr.status`).
- [ ] **Wave 2 · Daily Agent Efficiency & Resilience**
  - `ToolAnnotations` on all 12 tools; shrink `tools/list` serialized payload to `<= 16,000` bytes (~4,000 tokens); bridge ASR NDJSON segments to MCP `notifications/progress`; bounded in-memory session memoization + single-flight for `get_video_transcript` & deduplicated `get_video_info`; `-352`/412 circuit breaker cooldown; `fast-check` property tests for core security/parsing invariants.
- [ ] **Wave 3 · Chinese-First & Open ASR Ecosystem**
  - Add `sherpa-onnx` (`SenseVoiceSmall int8` + VAD Chinese default; optional `FireRedASR2`, `Qwen3-ASR-0.6B`), retain `faster-whisper`; support existing local model reuse and localhost-default OpenAI-compatible `/v1/audio/transcriptions` providers (never mutable via MCP).
- [ ] **Wave 4 · MCP SDK v2 & Dual-Mode CLI/Skill**
  - 4A: migrate to `@modelcontextprotocol/server@2.5+` dual-era stdio before v1.x maintenance ends (~late Jan 2027).
  - 4B: evaluate optional read-only CLI content commands, provenance-rich Local Source Export (Markdown/JSON), thin companion Skill, and optional compact danmaku / Watch Later.

## Next Action

Invoke `/to-spec` (or start Wave 1 spec & vertical-slice breakdown under `docs/specs/wave-1-onboarding/` with `to-spec` + `to-tickets`), then implement tickets sequentially on `feat/v2-polish`.

## Release Gate (Always Manual)

- Local commits on `feat/v2-polish` are authorized per verified slice.
- `git push`, PR creation, tagging, and npm publishing require explicit user approval **after** completing the pre-release 5-minute manual checklist (real Bilibili QR login, manual Cookie paste, and live Chinese ASR verification).
