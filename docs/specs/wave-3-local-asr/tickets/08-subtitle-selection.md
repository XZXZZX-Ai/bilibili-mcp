# 08: Select usable subtitles without an audio delay

**What to build:** Return the first eligible usable track and explain uncertainty without unnecessary requests or transcription.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 9, 10, 11

- [ ] Honor language, explicit track preference and AI exclusion. Prefer human tracks within equivalent choices. Bound alternative reads and stop on success. Preserve normal single human read and double AI read on misses.
- [ ] Exercise empty, unstable, wrong-language and overlong tracks followed by usable alternatives. Verify authenticated absence separately. Never return known-invalid text.
- [ ] Return usable sparse or uncertain tracks with bounded checks and limitations. No audio check, background work or unsupported confidence percentage. Preserve description and cache behavior.
- [ ] Exercise both video tools under authentication, parsing, timeout, transport and risk-control errors. No silent fallback to recognition. Compare first response and request count on identical healthy fixtures.
