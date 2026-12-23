# 04: Add Metadata Contextual Biasing and two-stage Chapter-guided budgeting

**What to build:** Use Bilibili-native metadata safely to improve terminology accuracy, and turn long uncaptioned Videos from dead-end budget failures into Chapter-guided progressive transcription with VAD-aware speech budgeting.

**Blocked by:** 02: Upgrade Whisper seeking, unified VAD, and general CTranslate2 import

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 7, 9, 10, 11

- [ ] Extract bounded Metadata Contextual Biasing terms (<= 100 characters, sanitized of control characters and prompt-injection patterns) strictly from Video title, current Part title, and matching Chapter titles—never from descriptions or comments—and include biasing identity in Session Transcript Cache keys.
- [ ] Inject biasing hints according to each provider's declared capability (`initial_prompt` for `faster-whisper`, `prompt` for loopback services, `hotwords` for transducer runtimes, or clean no-op when unsupported) while keeping raw recognition output immutable.
- [ ] Replace volatile in-memory throughput fitting with stable pre-download device-tier caps (`Smart` mode), and enrich `ASR_BUDGET_EXCEEDED` structured responses with available Chapter intervals or suggested bounded slices so Agents can read targeted Transcript Ranges immediately.
- [ ] Apply post-download VAD Active Speech Budget verification on actual detected speech seconds so sparse-speech/silent/music Videos avoid hallucination and unnecessary rejection, and emit bounded structural `limitations` (never silently rewriting or deleting cues) when abnormal repetition or empty speech spans are detected.
- [ ] Add `fast-check` property tests for contextual biasing sanitization/length bounds and targeted tests for Chapter-guided budget payloads, cache partitioning, and active-speech accounting; verify with `npm run verify:local`.
