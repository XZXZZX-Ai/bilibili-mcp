# 10: Recognize just the requested interval after full download

**What to build:** Let callers search or read an interval without paying whole-Part inference cost when the provider supports bounded recognition.

**Blocked by:** 02

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 13, 14, 15, 16

- [ ] Exercise a five-minute interval in a two-hour fixture. Assert only the interval plus documented bounded context reaches recognition. Account separately for full download. Unsupported providers disclose the limitation without silent expansion.
- [ ] Test one-sided and boundary ranges, source-relative timestamps, inclusive overlap, literal query, context and links. No padding leaks or whole-Part retry on no match.
- [ ] Prove partial, disjoint, overlapping and complete reads cannot claim missing coverage. Reuse compatible full results and coalesce identical requests. Preserve cache caps, cancellation, progress and cleanup.
- [ ] Expose actual work duration for budget estimation. Keep whole-Part resource caps even with a short range.
