# 03: Full-Stage Redacted MCP `notifications/progress` Bridge for ASR

**What to build:** Bridge full-lifecycle `Managed Local ASR` stages (audio download, model loading heartbeat, and streaming NDJSON segments) into throttled, strictly monotonic, redacted MCP `notifications/progress` frames whenever the caller supplies `_meta.progressToken`, fanning out safely to all coalesced Singleflight waiters.

**Blocked by:** 02 (Ephemeral `Session Transcript Cache` and Same-`Part` Singleflight)

**Status:** ready-for-agent

- [ ] The MCP `CallToolRequestSchema` handler reads optional `request.params._meta?.progressToken` and threads a guarded progress reporter into `get_video_transcript` ASR execution; when no `progressToken` is supplied, zero `notifications/progress` frames are emitted.
- [ ] ASR execution reports lifecycle progress across all three stages: temporary audio download progress, model loading / startup heartbeat prior to first NDJSON `meta` record, and incremental streaming NDJSON segment progress during `child.stdout` reads (while preserving the 2 MiB `MAX_ASR_STDOUT_BYTES` ceiling and full final `parseAsrNdjson` validation).
- [ ] Emitted `notifications/progress` updates are throttled (~2s interval within a stage, immediate on stage transitions and completion) and have strictly monotonically increasing numeric `progress` values.
- [ ] Every emitted progress `message` is strictly redacted: never contains local filesystem paths, temp directories, Bilibili media URLs, Cookie/secret values, or raw transcript text.
- [ ] When multiple concurrent callers coalesce onto one in-flight ASR job via Singleflight, every active waiter that provided its own `_meta.progressToken` receives monotonic updates for its token; waiters without a token receive none; a canceled waiter stops receiving updates immediately.
- [ ] Errors thrown by the client notification sink are caught and isolated so progress delivery failures never abort or fail the ASR transcription, and MCP `stdout` remains 100% pure JSON-RPC.
- [ ] Tests cover full-stage streaming notifications, throttling, monotonicity, strict redaction, multi-waiter fan-out, no-token silence, and notification error isolation, and `npm run verify:local` passes.
