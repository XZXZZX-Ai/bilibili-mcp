# 05: Dev-Only `fast-check` Property-Based Security & Parsing Suite

**What to build:** Add `fast-check` as a dev-only dependency with bounded, fast property-based tests guarding five critical parsing and security boundaries: BVID/URL extraction & sanitization, media URL/SSRF validation, opaque pagination cursor tamper resistance, transcript range slicing & keyword search, and ASR NDJSON parsing & secret redaction.

**Blocked by:** 02 (`Session Transcript Cache` and Same-`Part` Singleflight), 03 (ASR `notifications/progress` Bridge)

**Status:** done

- [x] `fast-check` is installed strictly in `devDependencies` (zero runtime `dependencies` changes and zero published tarball leaks confirmed by `scripts/verify-local.mjs`).
- [x] Property tests enforce bounded fast execution budgets (`numRuns` bounded so full `npm test` remains fast) with zero vacuously true assertions.
- [x] Property suite 1 verifies BVID/URL extraction and sanitization invariants (exact BVID casing round-trip, safe rejection of malformed/oversized/control-character inputs without unhandled throws).
- [x] Property suite 2 verifies media URL and SSRF/pinned-HTTPS validation invariants (allowlisted HTTPS media URLs accepted; non-HTTPS, userinfo, non-default port, unallowlisted hosts, and private/loopback/link-local/Fake-IP `198.18.0.0/15` addresses always rejected).
- [x] Property suite 3 verifies Favorites and Creator Content opaque cursor invariants (valid round-trips, strict rejection of tampered/truncated/non-base64url/oversized/cross-`mid`/cross-`section`/cross-`container_id`/prototype-pollution payloads before any network call).
- [x] Property suite 4 verifies transcript range slicing and keyword search invariants (overlap filtering, monotonic segment ordering, at-most-one `Transcript Match` per `Subtitle Segment`, `Transcript Context` bounded inside the requested range, accurate `truncated` flag, and `timestamp_url` alignment).
- [x] Property suite 5 verifies ASR NDJSON parsing and secret redaction invariants (valid generated streams parse cleanly; malformed/non-monotonic/count-mismatched/extra-key/oversized inputs throw `ASR_OUTPUT_INVALID`; `redactSecrets` scrubs arbitrary injected Cookie/token values).
- [x] `npm run verify:local` passes with the property suites included.
