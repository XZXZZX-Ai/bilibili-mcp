# 09: Authorize automatic transcription within a local budget

**What to build:** Let users choose on demand, Smart or local transcription first while keeping ordinary subtitle requests fast and predictable.

**Blocked by:** 02, 08

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 2, 9, 11, 12, 13

- [ ] Test all presets from local configuration through the transcript tool. Preserve on-demand upgrades, explicit opt-in, force bypass, AI exclusions, description rules and explicit fallback refusal. Keep video info free of recognition.
- [ ] Smart starts recognition only on confirmed absence after eligible alternatives. Never start for uncertainty, an empty search result or a failed request. No cached ASR bypass of policy.
- [ ] Record the chosen budget defaults and precedence before enabling. Test measured estimates, missing estimates, duration fallback, exact boundary and overage. Count actual work and bound concurrent jobs.
- [ ] Over budget, return clear confirmation, range or metadata options without blocking stdio. An explicit request still obeys hard caps. A missing runtime produces setup guidance only.
