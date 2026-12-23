# 03: Add parent-bound Ephemeral ASR Worker, download-load overlap, and Session Audio Staging

**What to build:** Eliminate repeated cold model loads and repeated full-Part audio downloads during interactive multi-range exploration while keeping zero listening ports, zero cross-session persistence, and deterministic cleanup.

**Blocked by:** 02: Upgrade Whisper seeking, unified VAD, and general CTranslate2 import

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 5, 6, 13

- [ ] Implement a single-instance, parent-bound Ephemeral ASR Worker communicating over private stdio newline-delimited JSON with zero listening network ports, exposing an honest `model_reused` indicator in diagnostics/timing without leaking paths or secrets.
- [ ] Enforce automatic worker shutdown after 120 seconds idle, immediately on parent `stdin` EOF, on provider/model/device change, on credential reload, or on timeout/cancellation/crash, with isolated tests proving zero orphaned child processes.
- [ ] Overlap initial Bilibili audio download with asynchronous cold worker startup and model loading once admission succeeds, aborting and cleaning up both paths cleanly if either fails or all coalesced waiters cancel.
- [ ] Add single-slot Session Audio Staging (at most 1 Part, <= 128 MiB, 5-minute idle TTL, credential-isolated under a `0700` private temporary subdirectory) active strictly after Transcript Range recognition so consecutive range queries on the same Part reuse the staged file without re-downloading.
- [ ] Guarantee immediate deletion of any staged audio file on whole-Part recognition completion, slot replacement by another Part, credential change, TTL expiry, or process exit, with automated regression and property tests for isolation and cleanup.
- [ ] Verify through both MCP stdio entry points, `npm run verify:local`, and `npm run test:fake-ip`.
