# 12: Evaluate optional audio checks and selective gap repair

**What to build:** Decide when explicitly requested audio comparisons or gap repair would help without slowing normal subtitle access.

**Blocked by:** 08, 10

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 9, 11, 15, 18

- [ ] Compare correct, mismatched, translated, silent, musical and partially missing passages with permitted fixtures. Include a mismatch outside sampled audio. Describe false alarms and missed errors.
- [ ] Compare local gap recognition, full recognition and returning caveated subtitles for a ten-minute gap in a ninety-minute fixture. Include download and startup costs, budget, overlap and per-segment source requirements.
- [ ] Record separate dated go, defer or reject decisions. No evidence beyond sampled passages, fabricated alignment, new default wait, background jobs or production repair path.
