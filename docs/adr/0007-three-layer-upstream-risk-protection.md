# ADR 0007: Use Three-Layer Anti-Abuse Protection Instead of a Global Hard Lockout

Status: Accepted on 2026-12-11.

## Context

Bilibili anti-abuse responses come in two distinct forms: HTTP `412` (edge/WAF rate or IP blocking) and business error code `-352` (risk-control challenge or stale browser fingerprint/signature). Previously, the server mapped HTTP `412` to generic `NETWORK_ERROR` with `retryable: true` (actively encouraging AI agents to retry in tight loops) and `-352` to generic `BILIBILI_API_ERROR`, while `buvid` fingerprints stayed cached for 24 hours. At the same time, existing modules already recover from certain `412` and comment failures via non-WBI fallback, and Bilibili enforces stricter risk controls on search/comments than on direct video/subtitle reads.

## Decision

Handle Bilibili `-352` and HTTP `412` risk-control signals with a three-layer design that separates transient self-recovery from genuine sustained blocks:

1. **Layer 1 — Single-Request Silent Self-Recovery**: Preserve existing non-WBI fallback for `412` and comments. On a first `-352` inside an operation, clear potentially stale in-memory `buvid` and WBI caches and perform at most one bounded retry within the operation deadline before treating the call as failed.
2. **Layer 2 — Honest Non-Retryable Risk Error**: When a call still ends in unrecovered `-352` or HTTP `412` after Layer 1, return a dedicated structured risk-control error (`retryable: false`, `user_action_required: true`) with cause-specific bilingual guidance so well-behaved AI agents stop immediately and inform the user—without locking the server on the first failure.
3. **Layer 3 — Endpoint-Family Short Fuse (`Upstream Risk Cooldown`)**: Guard against uncooperative agents that ignore `retryable: false` using a tri-state circuit breaker scoped per endpoint family (`search`, `comments`, `creator_content`, `favorites`, `video`, `short_link`):
   - Trip only after **2 consecutive unrecovered `-352` or `412` failures within 60 seconds** in the same family (any successful call in that family resets the counter).
   - Cool down for **15 seconds**, escalating to a **30-second cap** if a half-open probe also fails with risk control; include remaining `retry_after_seconds` in the structured error.
   - Never block local tools, memory cache hits, unrelated endpoint families, or `check_bilibili_credentials`; immediately clear all cooldown state whenever Wave 1 credential hot-reload loads fresh credentials.
   - The `short_link` family handles HTTP 412 independently; a direct BVID or full video URL remains available during a short-link cooldown.
   - Never classify `-101` (`COOKIE_EXPIRED`), `-403` (`PAID_VIDEO`/`ACCESS_DENIED`), `-404` (`COMMENTS_DISABLED`), missing subtitles, or ordinary transport/DNS failures as risk control.

## Considered Options

- **Global 30–120s lockout on the first `-352` or `412`**: Rejected because stale 24-hour `buvid` caches and recoverable WBI `412` fallbacks would falsely lock out the entire server for up to two minutes during interactive chats.
- **No circuit breaker at all (error text only)**: Rejected because some agent runtimes ignore `retryable: false` or issue parallel retries, amplifying account/IP risk.
- **Ultra-short 5s cooldown after 3 failures in 15s**: Rejected because multi-turn LLM tool loops often span >15s across 3 calls (missing real loops) and 5s is too brief for Bilibili `412` edge windows to subside.

## Consequences

- Transient fingerprint/WBI staleness resolves transparently without bothering the user or tripping a lockout.
- Search or comment risk controls cannot lock out direct BVID subtitle/video reads or cached follow-up queries.
- Re-authenticating via `setup` immediately clears cooldowns without restarting the MCP server.
