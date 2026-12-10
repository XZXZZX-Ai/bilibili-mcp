# 02: Ephemeral `Session Transcript Cache` and Same-`Part` Singleflight (Shared with `get_video_info`)

**What to build:** Add a strictly bounded, memory-only, credential-partitioned `Session Transcript Cache` and same-`Part` Singleflight request coalescer with reference-counted cooperative cancellation, shared between `get_video_transcript` and `get_video_info`, so follow-up slices, timestamps, keyword searches, and concurrent same-`Part` calls reuse normalized raw `Subtitle Segment` arrays without disk persistence or cross-account leakage.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `CredentialManager` exposes a non-secret active credential scope fingerprint (anonymous vs. hashed account scope, zero raw Cookie values) and tracks credential reloads/changes so dependent caches never leak entries across Wave 1 `global_config` hot reloads or account switches.
- [ ] `Session Transcript Cache` enforces hard in-memory limits (`8 MiB` byte budget, `32` Parts max, `30 minutes` TTL, LRU eviction) and writes zero transcript data to disk.
- [ ] Normalized `Part`-level raw `Subtitle Segment` entries are cached for verified `subtitle`, `ai_subtitle`, and successful `asr` results; follow-up `get_video_transcript` range slices, timestamp toggles, and keyword queries hit memory directly without re-fetching Bilibili subtitles or re-running `Managed Local ASR`.
- [ ] Cache lookup respects mode boundaries: `force_asr: true` never hits subtitle entries; `fallback_to_asr: false` never hits ASR entries; follow-up `fallback_to_asr: true` or `force_asr: true` calls on a previously ASR-transcribed `Part` hit the cached ASR entry directly.
- [ ] Missing subtitles, description fallbacks, failed `Bilibili AI Subtitle` integrity assessments, `COOKIE_EXPIRED`, and transient network/ASR errors are never negative-cached.
- [ ] `get_video_info` shares the underlying normalized `Part` transcript cache/Singleflight layer with `get_video_transcript` and partitions its video-info cache entries by active credential scope fingerprint.
- [ ] Concurrent calls for the same `Part` and resolution key coalesce via Singleflight with reference-counted cancellation: aborting one caller detaches only that waiter, while underlying network fetch or ASR subprocess aborts only when all active waiters cancel.
- [ ] Same-`Part` concurrent ASR calls coalesce cleanly instead of returning a false `ASR_BUSY`, while concurrent ASR calls for different `Part`s preserve the single-process cap (`ASR_BUSY`).
- [ ] Targeted unit/integration tests verify cache hits, LRU/byte/TTL bounds, credential partitioning, non-negative-caching, `get_video_info` sharing, reference-counted cancellation, and same-Part vs. cross-Part ASR concurrency, and `npm run verify:local` passes.
