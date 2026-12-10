# 04: Three-Layer `-352` / HTTP `412` Anti-Abuse Protection and `Upstream Risk Cooldown`

**What to build:** Protect users and accounts from Bilibili `-352` and HTTP `412` anti-abuse errors with a three-layer defense: silent single-request `buvid`/WBI refresh recovery (preserving existing 412/comment fallbacks), an honest non-retryable `UPSTREAM_RISK_CONTROL` structured error, and a per-endpoint-family short-fuse circuit breaker that never blocks unrelated families, cache hits, local tools, or credential checks and resets immediately on credential reload.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Fingerprint and WBI modules expose cache reset helpers (`clearBuvidCache` and `clearWbiCache`), and a first business `-352` inside an operation clears both stale caches and performs at most one bounded retry within the existing operation deadline (refreshing `buvid` Cookie headers when applicable).
- [ ] Existing non-WBI HTTP `412` fallbacks (`getVideoInfo`, `getVideoSubtitle`) and comment fallbacks (`getVideoComments`) remain intact; recovered intermediate fallbacks do not surface errors or increment cooldown failure counters.
- [ ] Final unrecovered `-352` or HTTP `412` failures throw `UpstreamRiskControlError` and map to structured error code `UPSTREAM_RISK_CONTROL` (`category: "rate_limit"`, `retryable: false`, `user_action_required: true`) with cause-specific bilingual guidance and `details` (`endpoint_family`, `api_code` or `status_code`, and `retry_after_seconds` during cooldown). HTTP `412` is no longer retried by `retryableFetch` or misclassified as `retryable: true` `NETWORK_ERROR`.
- [ ] A clock-injectable per-endpoint-family tri-state circuit breaker (`search`, `comments`, `creator_content`, `favorites`, `video`) trips to `open` (`15s` cooldown) only after **2 consecutive unrecovered `-352` or `412` failures within 60 seconds** in the same family; a single isolated failure does not lock out the family, any success in that family resets the counter, and a failed `half_open` probe escalates cooldown to a `30s` cap.
- [ ] Active cooldown in one endpoint family never blocks local tools (`get_credential_setup_instructions`), memory cache hits (`Session Transcript Cache` / video cache), other endpoint families, `check_bilibili_credentials` (`/x/web-interface/nav`), or `buvid`/WBI bootstrap calls.
- [ ] Reloading or changing credentials (including Wave 1 `global_config` hot reload, `setCredentials`, or `clearCredentials`) immediately clears all endpoint-family cooldown state without restarting the MCP server.
- [ ] `-101` (`COOKIE_EXPIRED`), `-403` (`PAID_VIDEO` / `ACCESS_DENIED`), `-404` (`COMMENTS_DISABLED`), empty subtitles, HTTP `429`, HTTP `5xx`, and ordinary network/DNS errors are never classified as `UPSTREAM_RISK_CONTROL` and never trip cooldown.
- [ ] Unit and integration tests cover all three layers, family isolation, half-open recovery and 30s escalation, credential-reload reset, and non-misclassification, and `npm run verify:local` passes.
