# 02: Keep existing installations working across provider changes

**What to build:** Run a previously configured faster-whisper installation through the shared transcript path without forcing reinstall, changing devices or losing cancellation.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 2, 12, 15, 16

- [ ] Demonstrate legacy tiny, base and small states through isolated doctor and transcript calls. Preserve supported migration, explicit device choice and on-demand defaults. No background installation.
- [ ] With fixture audio, verify forced and fallback paths, source identity, timing, formatted/structured parity, safe progress and actionable unavailable-provider errors.
- [ ] Prove a changed provider, model or credential cannot reuse stale results. Coalesce identical work, keep other waiters alive when one cancels, and release child and temporary media when the last leaves.
- [ ] Test malformed output, timeout and failure cleanup through a controlled process. Preserve fixed ceilings, media pinning and the existing bounded cache.
