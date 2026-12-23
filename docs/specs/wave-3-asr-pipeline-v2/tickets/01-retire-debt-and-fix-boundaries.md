# 01: Retire legacy debt and repair loopback, subtitle, and schema defects

**What to build:** Remove unverified Wave 3 complexity (`Fun-ASR-Nano` private Python adapter and `local-first` preset) and fix concrete reliability bugs across loopback services, subtitle track caps, installer backup residue, and Tool Schema Budget headroom.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 4, 9, 12, 13, 14

- [ ] Remove the unverified private `Fun-ASR-Nano` Python adapter, its 10-file pinned manifest, and setup/discovery branches; handle legacy saved associations pointing to it gracefully with actionable guidance to configure a loopback service or managed provider instead.
- [ ] Retire the `local-first` Automatic ASR preset so only `On Demand` (default) and `Smart` (opt-in) exist; migrate or safely downgrade any legacy `local-first` preference without failing startup, and fix `ASR_BUDGET_EXCEEDED` guidance to recommend `fallback_to_asr: true` or a narrower interval rather than `force_asr: true`.
- [ ] Fix loopback OpenAI-compatible transcription service compatibility while preserving strict [ADR 0008](../../../adr/0008-local-only-transcription.md) loopback isolation: tolerate up to +2 s segment end rounding over Part duration, treat `segments: null` as untimed text, fall back from `127.0.0.1` to `[::1]` on `localhost` connection refusal, and reject credential echoes only when matching the actual configured service secret rather than generic words (`Bearer`, `api_key`, `cookie`) in transcript prose.
- [ ] Cap subtitle inspection at the top three ranked eligible tracks and degrade cleanly to absent with a `tracks_capped` limitation instead of throwing a resource error that blocks `Smart` or explicit fallback.
- [ ] Automatically prune obsolete `.venv-backup-*` directories after successful atomic runtime publication, and tighten verbose tool descriptions so `tools/list` maintains comfortable headroom under 16,000 bytes across both stdio entry points.
- [ ] Verify with targeted regressions, `npm run verify:local`, and `npm run test:fake-ip`.
