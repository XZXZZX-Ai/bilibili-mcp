# 11: Determine when partial downloads are reliable

**What to build:** Decide whether short requests can also save network traffic without weakening media protections.

**Blocked by:** 10

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 14, 18

- [ ] Use synthetic indexed fragmented media and fixture HTTP responses to compare a selected interval against decode of the complete file. Check initialization, index, independent fragments and timeline recovery. Do not estimate offsets from average bitrate.
- [ ] Exercise valid 206 and Content-Range, ignored ranges returning 200, 416, truncated bytes, malformed or missing index, redirects, cancellation and aggregate ceilings. Avoid accidental full reads. Preserve pinned media requests.
- [ ] Record dated bytes, requests and timing with the same interval, eligibility rules and safe fallback costs. Separate fixture feasibility from unverified Bilibili behavior. Deliver a go, defer or reject decision only.
