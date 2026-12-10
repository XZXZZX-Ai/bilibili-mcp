# 02: State-Aware `SUBTITLE_UNAVAILABLE` and Enhanced `check_bilibili_credentials`

**What to build:** Enrich `check_bilibili_credentials` with `Credential Shadowing` (`shadowed_sources`) and a read-only `Managed Local ASR` readiness summary matching `doctor --json`, and make `SUBTITLE_UNAVAILABLE` errors adapt their actionable guidance to actual local credential status, local ASR readiness, `exclude_ai_subtitles`, and description fallback eligibility.

**Blocked by:** 01: Seamless `global_config` Hot Reload and QR-First Guidance Unification

**Status:** ready-for-agent

- [ ] A shared read-only `Local Readiness Check` summary helper powers both `doctor` and `check_bilibili_credentials` with zero network calls or subprocesses.
- [ ] `check_bilibili_credentials` preserves all existing response keys and adds `shadowed_sources` and `asr` (`status`, `model`, `device`, `compute_type`, `device_readiness`, `migration_status`, `failure_category`), maintaining strict separation between `Local Readiness Check` and `Live Session Verification` (`logged_in`).
- [ ] When `Credential Shadowing` is present (`shadowed_sources.length > 0`), `check_bilibili_credentials` surfaces clear bilingual remediation guidance pointing to process environment variables or project `.env` without exposing secret values.
- [ ] `get_video_transcript` passes real local state (`credentialsConfigured`, ASR readiness, `excludeAiSubtitles`, `fallbackToDescriptionAvailable`) when translating `NoSubtitleError` into `SUBTITLE_UNAVAILABLE`:
  - Unconfigured credentials prioritize QR-first `setup`.
  - Configured credentials with ready (or migratable) local ASR omit Cookie setup noise and direct the caller to retry with `fallback_to_asr: true`.
  - Configured credentials without ready local ASR omit Cookie setup noise and recommend `npx -y @xzxzzx/bilibili-mcp@latest setup --asr` (or `fallback_to_description: true` when eligible).
  - When `exclude_ai_subtitles: true` was set, guidance explicitly notes AI subtitles were excluded and offers turning it off or using `fallback_to_asr`.
- [ ] MCP `tools/call` seam tests cover every branch of the state matrix with explicit non-vacuous assertions and zero secret leakage, and `npm run verify:local` passes.
