# Wave 2 Specification: Daily Agent Efficiency & Resilience (`wave-2-efficiency`)

- **Triage Label:** `ready-for-agent`
- **Target Branch:** `feat/v2-polish`
- **Domain Authority:** [CONTEXT.md](../../../CONTEXT.md), [CODING_STANDARDS.md](../../../CODING_STANDARDS.md), [ADR 0004](../../adr/0004-lean-runtime-agnostic-workflow.md), [ADR 0006](../../adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md), [ADR 0007](../../adr/0007-three-layer-upstream-risk-protection.md)

## Problem Statement

Daily Agent workflows against the `MCP/CLI Capability Layer` currently suffer from five compounding efficiency and resilience gaps:

1. **Unannotated, bloated `tools/list` schema catalog**: None of the 12 MCP tools declare `ToolAnnotations`, preventing AI clients from distinguishing read-only local guidance from read-only network queries. Meanwhile, serialized `tools/list` output consumes **25,738 bytes (~6,435 tokens)** on every session turn—with `get_bilibili_creator_content.outputSchema` alone taking **9,965 bytes** due to repetitive JSON Schema negation matrices—eating Agent context headroom unnecessarily.
2. **Repeated subtitle fetches and redundant ASR work within a session**: `get_video_transcript` has zero memoization, so follow-up `Transcript Range` slices, timestamp toggles, or `Transcript Match` keyword queries on the same `Part` re-fetch Bilibili subtitles or re-run `Managed Local ASR`. Simultaneously, `get_video_info` maintains a separate, non-credential-partitioned video cache and duplicates subtitle fetching instead of sharing normalized `Subtitle Segment` data, while concurrent requests for the same `Part` duplicate upstream work or trigger false `ASR_BUSY` failures.
3. **Silent long-running ASR tool calls**: During `ASR Transcript` generation (audio download, weight loading, and streaming transcription), the MCP server emits zero `notifications/progress` frames even when the client passes `_meta.progressToken`, risking host tool-call timeouts and leaving users with no safe progress feedback.
4. **Misleading `-352` and HTTP `412` risk-control handling**: Bilibili HTTP `412` currently maps to generic `NETWORK_ERROR` with `retryable: true` (inviting tight Agent retry loops), `-352` maps to generic `BILIBILI_API_ERROR`, and stale 24-hour `buvid` fingerprints or WBI keys never self-refresh on a first `-352`. Conversely, a naive global lockout on the first failure would break interactive sessions and disable unrelated cached or direct BVID reads.
5. **Missing property-based invariant coverage**: Critical security and parsing boundaries (BVID/URL extraction, media URL/SSRF checks, opaque pagination cursors, transcript slicing/search, and ASR NDJSON parsing/redaction) rely solely on example-based tests without fuzz/property invariants.

## Solution

Deliver a cohesive five-part efficiency and resilience upgrade across the shared core and MCP server surface—preserving all existing tool names, input parameters, runtime output payloads, security redlines, and 100% offline automated verification:

1. **MCP `ToolAnnotations` and `Tool Schema Budget` gate (`<= 16,000` bytes)**: Annotate all 12 tools accurately (`readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false` for local-only setup instructions and `true` for the 11 network tools). Eliminate redundant `not.anyOf` negation matrices in `get_bilibili_creator_content.outputSchema` and tighten tool/parameter descriptions (keeping concise untrusted-Bilibili-data prompt-injection warnings) to bring serialized `tools/list` down to ~13.5–14.5 KB, locked by a default `<= 16,000` byte and 12/12 annotation gate in runtime verification.
2. **Ephemeral `Session Transcript Cache` and same-`Part` Singleflight**: Add a strictly bounded, memory-only, credential-partitioned per-process cache (`8 MiB` / `32 Parts` / `30 minutes` TTL / LRU / zero disk persistence / zero negative caching) storing normalized `Part`-level raw `Subtitle Segment` arrays (`subtitle`, `ai_subtitle`, and successful `asr`). Share this layer with `get_video_info` (also partitioning `get_video_info` caching by credential scope) and coalesce concurrent same-`Part` fetches or ASR runs via reference-counted cooperative cancellation.
3. **Full-stage redacted MCP `notifications/progress` bridge for ASR**: When a caller supplies `_meta.progressToken`, bridge audio download, model load heartbeat, and streaming NDJSON segment progress into throttled (~2s or stage transition), strictly monotonic, redacted MCP `notifications/progress` notifications—broadcasting to all coalesced Singleflight waiters that supplied tokens while isolating delivery failures and emitting nothing when no token is provided.
4. **Three-layer `-352` / HTTP `412` anti-abuse protection (`Upstream Risk Cooldown`)**:
   - Layer 1 preserves existing non-WBI `412` and comment fallbacks, and adds a single bounded operation-scoped self-recovery on a first `-352` after clearing stale in-memory `buvid` and WBI caches.
   - Layer 2 returns a dedicated `UPSTREAM_RISK_CONTROL` structured error (`category: "rate_limit"`, `retryable: false`, `user_action_required: true`) with cause-specific bilingual guidance whenever `-352` or `412` remains unrecovered.
   - Layer 3 enforces a per-endpoint-family (`search`, `comments`, `creator_content`, `favorites`, `video`) tri-state circuit breaker tripping only after **2 consecutive unrecovered `-352`/`412` failures within 60 seconds** (`15s` cooldown, escalating to `30s` cap on failed half-open probe), leaving local tools, cache hits, unrelated endpoint families, and `Live Session Verification` unblocked, and resetting immediately on credential reload.
5. **Dev-only `fast-check` property test suite & bilingual closeout**: Add bounded, deterministic `fast-check` property suites guarding five core parsing and security boundaries, synchronize bilingual docs, record controlled before/after measurements, and close out Wave 2 offline verification.

## User Stories

1. As an `Evidence User` in an MCP host that enforces tool safety confirmations, I want all 12 tools to declare `readOnlyHint: true` and `destructiveHint: false`—with `openWorldHint: false` on local-only setup instructions—so that my client can trust read-only Bilibili tools accurately.
2. As an `Evidence User` running multi-turn conversations, I want `tools/list` schema overhead cut from ~25.7 KB to `<= 16,000` bytes (~4,000 tokens) without breaking any tool names, input arguments, or output shapes, so that more context window remains for actual video content.
3. As a maintainer, I want `npm run verify:local` to enforce the `<= 16,000` byte `Tool Schema Budget` and 12/12 `ToolAnnotations` coverage by default, so that future schema edits cannot silently regress token usage.
4. As an `Evidence User` inspecting a long `Part`, I want follow-up `get_video_transcript` calls with `start_seconds`/`end_seconds`, `include_timestamps`, or `query` keyword searches to hit the in-memory `Session Transcript Cache` instantly instead of re-fetching subtitles or re-running `Managed Local ASR`.
5. As an `Evidence User` who summarizes a `Video` via `get_video_info` and then searches timestamps via `get_video_transcript` (or vice versa), I want both tools to share the underlying normalized `Part` segments so Bilibili is not queried twice for the same subtitle track.
6. As a privacy-conscious user, I want the `Session Transcript Cache` to stay strictly in RAM (`8 MiB` max, `32 Parts` max, `30m` TTL) and disappear completely when the server exits, leaving zero viewing history on disk.
7. As an `Evidence User` who switches Bilibili accounts via Wave 1 `global_config` hot reload, I want cached transcript and video-info entries partitioned by active credential scope (anonymous vs. authenticated account fingerprint) with zero raw Cookie values in cache keys, so account switches never serve another account's cached entries.
8. As an `Evidence User` whose video temporarily lacked subtitles or returned a corrupted `Bilibili AI Subtitle`, I want missing subtitles, description fallbacks, integrity failures, and transient errors never to be negative-cached, so retrying after captions appear or login refreshes always re-checks upstream.
9. As a `Workflow Integrator` issuing concurrent `get_video_transcript` calls for the same `Part` (including concurrent ASR calls), I want Singleflight coalescing to execute only one upstream fetch or ASR job instead of duplicating work or throwing a false `ASR_BUSY`.
10. As a `Workflow Integrator` whose one concurrent caller cancels mid-flight, I want reference-counted cancellation to abort only that canceled caller while keeping the shared fetch or ASR job alive for remaining callers—and aborting the underlying subprocess/request immediately once the last waiter cancels.
11. As a `Workflow Integrator` issuing concurrent ASR calls for two *different* `Part`s, I want the single-process ASR concurrency ceiling (`ASR_BUSY`) to remain strictly enforced so CPU/RAM limits are never exceeded.
12. As an `Evidence User` whose MCP client supplies `_meta.progressToken` during `ASR Transcript` generation, I want throttled, strictly monotonic `notifications/progress` updates across audio download, model loading, and streaming NDJSON segments, so my client stays alive and shows live status.
13. As a security-conscious user, I want ASR `notifications/progress` messages never to include local file paths, temporary directories, Bilibili media URLs, Cookie values, or raw transcript text.
14. As a `Workflow Integrator` with multiple coalesced callers waiting on one ASR job, I want every active waiter that supplied its own `_meta.progressToken` to receive monotonic progress notifications, while callers without a `progressToken` receive zero progress frames.
15. As an `Evidence User` on an older MCP client that ignores progress or fails notification delivery, I want notification send errors never to interrupt or fail the ongoing ASR transcription.
16. As an `Evidence User` hitting a stale 24-hour `buvid` fingerprint or expired WBI key (`-352`), I want the server to silently clear cached `buvid`/WBI state and retry once within the operation deadline before surfacing an error.
17. As an `Evidence User` hitting Bilibili's non-WBI-recoverable HTTP `412` on video info, subtitles, or comments, I want existing non-WBI fallbacks to continue working seamlessly before any risk-control error is raised.
18. As an `Evidence User` facing genuine unrecovered `-352` or HTTP `412` anti-abuse blocking, I want a dedicated `UPSTREAM_RISK_CONTROL` structured error (`retryable: false`, `user_action_required: true`) with clear bilingual guidance explaining the cause—so my AI agent stops retrying immediately instead of hammering Bilibili.
19. As a `Workflow Integrator` running an agent that ignores `retryable: false`, I want `Upstream Risk Cooldown` to trip only after **2 consecutive unrecovered `-352`/`412` failures within 60 seconds** in the same endpoint family (`15s` cooldown, escalating to `30s` cap on failed half-open probe) and return `retry_after_seconds`.
20. As an `Evidence User` whose `search` or `comments` calls hit anti-abuse cooldown, I want direct BVID `video` reads, cached transcript queries, local setup instructions, and `check_bilibili_credentials` to remain completely unblocked.
21. As an `Evidence User` who re-authenticates via `setup` (triggering Wave 1 `global_config` hot reload), I want all endpoint-family cooldown states to clear immediately without restarting the MCP server.
22. As an `Evidence User` hitting `-101` (`COOKIE_EXPIRED`), `-403` (`PAID_VIDEO`/`ACCESS_DENIED`), `-404` (`COMMENTS_DISABLED`), empty subtitles, or ordinary network timeouts/5xx/429, I want those errors never to be misclassified as anti-abuse risk control or trip cooldowns.
23. As a maintainer, I want dev-only `fast-check` property tests covering BVID/URL extraction, media URL/SSRF validation, opaque pagination cursors, transcript slicing/search, and ASR NDJSON parsing/redaction to catch edge-case regressions automatically while keeping `npm test` fast and keeping production dependencies untouched.

## Implementation Decisions

### 1. MCP `ToolAnnotations`, `Tool Schema Budget` & Runtime Gate
- **Annotations contract**: Attach explicit `annotations` to all 12 tool definitions:
  - `get_credential_setup_instructions`: `{ readOnlyHint: true, destructiveHint: false, openWorldHint: false }`
  - All other 11 tools (`check_bilibili_credentials`, `check_mcp_update`, `get_video_info`, `get_video_comments`, `get_video_transcript`, `get_video_metadata`, `get_video_chapters`, `search_bilibili_videos`, `search_bilibili_creators`, `list_bilibili_favorite_videos`, `get_bilibili_creator_content`): `{ readOnlyHint: true, destructiveHint: false, openWorldHint: true }`.
- **Schema compression without contract breakage**:
  - Replace the 7 verbose `not.anyOf` field-exclusion matrices inside `get_bilibili_creator_content.outputSchema.oneOf` with compact discriminator variants (`properties` for `section`/`mode` + `required` fields per variant, retaining `additionalProperties: false` on the root object and valid JSON Schema structure for all output fields). Runtime payload fields returned by `get_bilibili_creator_content` remain 100% unchanged.
  - Trim repetitive prose across the 12 tool and parameter descriptions while preserving critical usage semantics, parameter constraints, and concise untrusted-Bilibili-data prompt-injection warnings on every Bilibili content tool.
  - Target total serialized `tools/list` size ~13.5–14.5 KB; hard ceiling `<= 16,000` bytes (~4,000 tokens).
- **Default runtime gate**: Update the offline runtime verification script so `maxToolsBytes` defaults to `16000` (still overridable via `--max-tools-bytes`) and explicitly asserts `annotatedCount === toolCount` (12/12) plus per-tool annotation invariants.

### 2. Ephemeral `Session Transcript Cache` & Same-`Part` Singleflight
- **Non-secret credential scope fingerprint**: Expose a lightweight, non-secret scope identifier from `CredentialManager` (e.g., `"anon"` when no active credentials exist, or `"acct:<short-sha256>"` derived from active `dedeuserid` + `sessdata`, plus a monotonic reload change counter / listener hook whenever effective credentials change via hot reload, `setCredentials`, or `clearCredentials`). Raw Cookie strings must never appear in cache keys, errors, or logs.
- **Bounded memory-only `Session Transcript Cache` module**:
  - Backed by `QuickLRU` (or equivalent O(1) LRU + byte-weight accounting matching existing `CacheManager` discipline) with fixed ceilings: `maxEntries = 32` Parts, `maxBytes = 8 * 1024 * 1024` (8 MiB), `maxAgeMs = 30 * 60 * 1000` (30 minutes).
  - Never touches the filesystem; clears cleanly on process exit (and exposes a reset helper for isolated unit tests).
  - Stores normalized raw segments (`SubtitleBodyItem[]`), `dataSource` (`"subtitle" | "ai_subtitle" | "asr"`), and optional `language`.
  - **Cache key & mode safety**:
    - Subtitle entries are keyed by `(credScope, bvid, cid, preferredLang ?? "", Boolean(excludeAiSubtitles))` and store only verified `subtitle` or `ai_subtitle` results (never empty lists, failed AI integrity checks, description fallbacks, or errors).
    - Successful ASR entries are keyed by `(credScope, bvid, cid, "asr")` and store only non-empty/valid `asr` results.
    - Lookup rules:
      - `forceAsr: true`: consults only the `asr` key (never returns subtitle entries).
      - `forceAsr: false`: consults the subtitle key first; if absent and `fallbackToAsr: true`, checks the `asr` key so follow-up range/timestamp/keyword calls on an ASR-transcribed `Part` hit memory directly without re-querying Bilibili. If `fallbackToAsr: false`, never returns an `asr` entry.
    - **Shared with `get_video_info`**: `getVideoInfoWithSubtitle` delegates subtitle acquisition to the same Part-level raw-segment cache + Singleflight layer, and partitions its own assembled `SubtitleData` video-info cache key with the same `credScope` fingerprint so credential hot reload never leaks cross-account data. Calling `get_video_info` followed by `get_video_transcript` (or vice versa) on the same `Part` and language/exclude settings reuses the cached raw segments without re-fetching Bilibili subtitles.
- **Same-`Part` Singleflight with reference-counted cooperative cancellation**:
  - Maintain an in-flight map keyed by effective resolution key (`subtitle` fetch key or `asr` job key).
  - When a caller joins an existing in-flight execution:
    - Increment waiter refcount and attach the caller's `AbortSignal` (and optional progress observer from Ticket 03).
    - If a caller aborts early, immediately reject only that caller with `AbortError`, detach its listeners, and decrement the refcount.
    - Only when the active waiter refcount drops to `0` does the shared internal `AbortController` fire, canceling the underlying network request or killing the ASR subprocess and triggering temp-file cleanup.
  - Because same-`Part` concurrent ASR calls join the in-flight `asr` key *before* acquiring the `activeTranscriptions` slot in `transcribeVideoPart`, same-`Part` concurrent ASR coalesces cleanly with zero false `ASR_BUSY`, while concurrent ASR calls for *different* `Part`s still hit `activeTranscriptions >= 1` and return `ASR_BUSY`.

### 3. Full-Stage Redacted MCP `notifications/progress` Bridge for ASR
- **Protocol wiring**:
  - In the MCP `CallToolRequestSchema` handler, inspect `request.params._meta?.progressToken` (string or finite number per MCP spec).
  - When present, construct a guarded progress emitter wrapping `extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, total?, message } })` that catches/swallows send errors safely (logging redacted warning only to stderr logger) so client transport errors never break tool execution.
  - When absent, pass `undefined` so zero notifications are constructed or emitted.
- **Full-lifecycle stage progression & throttling**:
  - Define a discriminated stage progress event union covering:
    1. `download`: audio download start and byte progress (`receivedBytes`, optional `totalBytes`)
    2. `model_load`: ASR runtime startup + periodic heartbeat while waiting for the first NDJSON `meta` record
    3. `transcribing`: incremental NDJSON `segment` arrival parsed line-by-line during `child.stdout` streaming (tracking segment count and latest segment end time relative to known Part `durationSeconds`)
    4. `complete`: final completion notification right before returning
  - Map events through a monotonic, throttled progress coordinator:
    - Minimum ~2,000 ms throttle interval between emissions within the same stage (configurable/injectable clock for deterministic tests); stage transitions emit immediately.
    - Strictly monotonic numeric `progress` (each emitted notification has `progress > lastEmittedProgress`; `total: 100` normalized percentage scale—e.g. download `0..20`, model load `21..30`, transcribing `31..99`, complete `100`—or strictly increasing counter with bounded percentage semantics so every client progress bar renders cleanly and never goes backwards).
    - **Strict redaction**: `message` contains only generic stage labels, redacted numeric counters (e.g., MB downloaded, elapsed seconds, segment count / audio position), and never includes file paths, temp dirs, URLs, credentials, or any `segment.text` content.
    - **Streaming NDJSON safety**: Incremental line scanning during `child.stdout` streaming only observes safe progress markers (`meta` / `segment.end` / count) while preserving the exact 2 MiB `MAX_ASR_STDOUT_BYTES` cap and full final `parseAsrNdjson` structural validation before returning segments.
  - **Singleflight fan-out**: Register each coalesced waiter's optional progress callback on the in-flight ASR entry so every waiter with a `progressToken` receives monotonic updates for its own token, and detaches immediately if that waiter cancels.

### 4. Three-Layer `-352` / HTTP `412` Anti-Abuse Protection (`Upstream Risk Cooldown`)
- **Dedicated error model & guidance**:
  - Add `UpstreamRiskControlError` carrying:
    - `causeKind`: `"risk_352" | "http_412" | "cooldown"`
    - `endpointFamily`: `"search" | "comments" | "creator_content" | "favorites" | "video"`
    - `apiCode?`: `-352`
    - `statusCode?`: `412`
    - `retryAfterSeconds?`: positive integer when rejected by an active cooldown
  - Map `UpstreamRiskControlError` in structured error guidance to:
    - `code`: `"UPSTREAM_RISK_CONTROL"`
    - `category`: `"rate_limit"`
    - `retryable`: `false`
    - `user_action_required`: `true`
    - Cause-specific bilingual `message_en`/`message_zh` and `next_steps_en`/`next_steps_zh` (distinguishing `-352` risk challenge, HTTP `412` edge/WAF block, and active family cooldown with wait seconds; advising users to pause, verify login via `setup` if needed, or avoid tight automated retry loops).
    - `details`: `{ endpoint_family, api_code?, status_code?, retry_after_seconds? }` (zero Cookie values or raw URLs).
  - Ensure `retryableFetch` does **not** automatically retry `UpstreamRiskControlError` or HTTP `412`.
- **Endpoint-family classification**:
  - Map Bilibili API paths to five families:
    - `search`: `/x/web-interface/search/*`
    - `comments`: `/x/v2/reply/*`
    - `creator_content`: `/x/space/*`, `/x/polymer/web-space/*`, `/x/series/*`, `/x/polymer/web-dynamic/*`
    - `favorites`: `/x/v3/fav/*`
    - `video`: `/x/web-interface/view`, `/x/web-interface/wbi/view`, `/x/player/*`
  - Explicitly exempt `/x/web-interface/nav` (`Live Session Verification` & WBI bootstrap) and `/x/frontend/finger/spi` (`buvid` bootstrap), as well as local tools and in-memory cache hits.
- **Layer 1 — Single-request silent self-recovery**:
  - Add `clearBuvidCache()` (in fingerprint module) and `clearWbiCache()` (in WBI module).
  - Preserve existing non-WBI `412` fallback in `getVideoInfo` and `getVideoSubtitle`, and existing comment fallback in `getVideoComments`. Ensure intermediate recoverable fallbacks do **not** trip or increment Layer 3 failure counters—only the final unrecovered operation outcome counts!
  - On a first business `-352` inside an operation, clear stale in-memory `buvid` and WBI caches and execute at most **one** bounded retry within the current operation deadline (rebuilding any `buvid3`/`buvid4` Cookie header from fresh `getBuvid()` when the caller uses `buvid`).
- **Layer 3 — Per-endpoint-family tri-state circuit breaker**:
  - Implement a dedicated, clock-injectable `UpstreamRiskGuard` module (states: `closed`, `open`, `half_open`) per endpoint family:
    - **Before network call**: check family state; if `open` and `now < openUntil`, throw `UpstreamRiskControlError("cooldown", family, { retryAfterSeconds: Math.max(1, Math.ceil((openUntil - now) / 1000)) })` without sending a network request. If `open` and `now >= openUntil`, transition to `half_open` and permit one recovery probe (concurrent calls during an active probe fail fast with cooldown remaining or wait cleanly without storming upstream).
    - **On success**: reset family to `closed`, clear failure timestamps and cooldown duration.
    - **On final unrecovered `-352` or HTTP `412`**:
      - From `half_open`: immediately transition back to `open` with `30_000` ms cap (`30s`).
      - From `closed`: record failure timestamp, prune entries older than `60_000` ms; if consecutive unrecovered failures within `60s` reach `2`, transition to `open` for `15_000` ms (`15s`). First isolated failure leaves state `closed` (returns Layer 2 `UPSTREAM_RISK_CONTROL` without locking the server).
    - **Non-risk errors**: `-101` (`COOKIE_EXPIRED`), `-403` (`PAID_VIDEO`/`ACCESS_DENIED`), `-404` (`COMMENTS_DISABLED`), empty subtitles, HTTP `429`, HTTP `5xx`, timeouts, and transport/DNS errors never increment risk failure counts and never trip cooldown.
    - **Immediate reset on credential change**: Whenever `CredentialManager` observes a credential reload/update/clear (e.g., Wave 1 `global_config` hot reload), clear all endpoint-family breaker states immediately.

### 5. Dev-Only `fast-check` Property-Based Test Suite
- Install `fast-check` strictly under `devDependencies` (zero changes to `dependencies` or published package files).
- Configure bounded fast run budgets (e.g., `numRuns: 100` per property, deterministic seed logging) so full `npm test` remains fast and CI-friendly.
- Cover all 5 pure boundaries with zero vacuously true assertions:
  1. **BVID/URL extraction & sanitization**: valid canonical/URL forms round-trip preserving exact BVID casing; arbitrary control characters / oversized / malformed inputs either sanitize safely or throw `ValidationError` without unhandled exceptions or secret leaks.
  2. **Media URL & SSRF validation**: allowlisted `https://` Bilibili media hosts pass while non-HTTPS schemes, embedded userinfo, non-default ports, non-allowlisted hosts, loopback/private/link-local/Fake-IP (`198.18.0.0/15`) IPv4/IPv6 literals are always rejected.
  3. **Opaque pagination cursors (Favorites & Creator Content)**: valid cursors encode/decode cleanly and preserve binding fields; bit-flips, truncation, non-base64url chars, oversized strings, cross-`mid` / cross-`section` / cross-`container_id` mutations, and prototype-pollution JSON keys (`__proto__`, `constructor`) always throw `ValidationError` prior to any network call.
  4. **Transcript range slicing & keyword search**: returned segments always overlap `[startSeconds, endSeconds]`, preserve monotonic segment order, count each segment as at most one `Transcript Match` regardless of repeated keyword occurrences, keep `Transcript Context` strictly inside the filtered range, enforce `returned_matches <= max_matches` and `truncated === (total_matches > returned_matches)`, and keep `timestamp_url` aligned with `source_url` + `t`.
  5. **ASR NDJSON parsing & redaction**: valid generated `meta` + monotonic `segment*` + matching `done` streams parse identically with sanitized text; count mismatches, non-monotonic timestamps, extra keys, empty lines, oversized output, or malformed JSON always throw `AsrError("ASR_OUTPUT_INVALID")`; `redactSecrets` always scrubs arbitrary injected `SESSDATA`, `bili_jct`, `DedeUserID`, `Cookie`, and Bearer/API token values.

### 6. Bilingual Docs, Benchmark Proof & Closeout
- Update bilingual public documentation (`docs/tool-reference.md`, `docs/tool-reference.en.md`, `README.md`, `README_EN.md`) to cover `ToolAnnotations`, ephemeral `Session Transcript Cache`, ASR `notifications/progress`, and `UPSTREAM_RISK_CONTROL` / `Upstream Risk Cooldown`.
- Capture controlled, repeatable offline measurements per `benchmark-checklist` (exact before/after `tools/list` serialized bytes & approx tokens; cache-miss vs. cache-hit transcript slicing/search timing on a fixed offline fixture) and write `.scratch/verify-proof-wave2.json`.
- Update `PROJECT_STATUS.md` and `ROADMAP.md` after passing `no-comments`, `deslop`, dual-axis `code-review`, `npm run verify:local`, and `npm run test:fake-ip`.

## Testing Decisions

- **Observable behavior at agreed seams**: Test only through public module exports, MCP tool handlers, stdio JSON-RPC handshakes, and CLI entry points—never asserting private implementation details or relying on `vacuously true` loop/`.every()` assertions without asserting exact length or `length > 0` first.
- **100% offline & credential-isolated**: Every test runs in disposable temp directories with cleared `BILIBILI_*` env vars, synthetic credentials, and injected fetch/spawn/clock/notification stubs—never reading real host Cookies or hitting live Bilibili endpoints.
- **Seams & prior art**:
  - `ToolAnnotations` & `Tool Schema Budget`: extend `tests/server-tools.test.ts`, `tests/mcp-server-smoke.test.ts`, and `scripts/verify-runtime.mjs`.
  - `Session Transcript Cache` & Singleflight: extend `tests/bilibili-transcript.test.ts`, `tests/bilibili-request-count.test.ts`, `tests/cache.test.ts`, `tests/credentials-storage.test.ts`, and `tests/bootstrap-single-flight.test.ts`.
  - ASR `notifications/progress` bridge: extend `tests/asr-transcription.test.ts`, `tests/mcp-server-smoke.test.ts`, and add focused progress-bridge tests at the MCP server/handler seam.
  - Three-layer `-352` / `412` protection & `Upstream Risk Cooldown`: extend `tests/bilibili-http.test.ts`, `tests/bilibili-video-api.test.ts`, `tests/bilibili-fingerprint.test.ts`, `tests/bilibili-wbi.test.ts`, `tests/server-error-next-steps.test.ts`, and add focused circuit-breaker tests with controllable clock.
  - Property-based tests: add dedicated `tests/property-*.test.ts` (or consolidated bounded `tests/security-parsing-properties.test.ts`) using `fast-check` alongside existing unit tests (`bvid.test.ts`, `pinned-https.test.ts`, `bilibili-favorites.test.ts`, `bilibili-creator-content.test.ts`, `logger-redaction.test.ts`).

## Out of Scope

- New ASR engines (`sherpa-onnx`, `SenseVoiceSmall`, `FireRedASR2`, `Qwen3-ASR`, etc.), local model directory reuse, or OpenAI-compatible `Custom ASR Provider` endpoints (Wave 3).
- MCP SDK v2 migration (`@modelcontextprotocol/server`), read-only CLI content commands, `Local Source Export` (Markdown/JSON), compact danmaku, Watch Later, or companion Skill packaging (Wave 4).
- Persisting transcript cache entries to disk across server restarts.
- Global single-failure lockouts or classifying `-101` / `-403` / `-404` / ordinary network errors as anti-abuse risk control.
- Modifying any existing tool names, input parameter names/types, or breaking runtime output JSON structures.

## Further Notes

- Per [AGENTS.md](../../../AGENTS.md) and [docs/agents/issue-tracker.md](../../agents/issue-tracker.md), work tickets sequentially on `feat/v2-polish` in the main checkout (no extra git worktrees), checking off each ticket's acceptance criteria and committing locally per verified slice.
- `git push`, pull requests, tags, and npm publishing remain strictly gated on explicit user authorization and the 5-minute pre-release manual checklist in [docs/agents/verify.md](../../agents/verify.md).
