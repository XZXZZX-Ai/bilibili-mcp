# 07: Recommend an installation and device without surprises

**What to build:** Let a new user accept one suitable recommendation, choose by goal, inspect advanced options or skip. Give returning users a safe reuse path.

**Blocked by:** 03, 04

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 1, 2, 3, 4, 5, 8

- [ ] Exercise first setup, standalone setup, skip and absent-subtitle guidance. No unrequested downloads. Preserve non-interactive behavior and explicit device choices.
- [ ] Prefer a working selection and then verified reuse. Use platform, storage, memory and runtime readiness to explain a supported recommendation. Show measured estimates or mark them unknown.
- [ ] Test CPU-only, detected NVIDIA without working acceleration, ready GPU with evidence of benefit and deliberate CPU choice. Use the approved Chinese hint only when applicable. Offer GPU switching only if supported.
- [ ] Show advanced controls without forcing novice choices. Test unavailable devices, user-authorized CPU fallback and retention of the previous configuration on failure.
