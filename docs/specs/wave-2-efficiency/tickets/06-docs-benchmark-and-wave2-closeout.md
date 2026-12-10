# 06: Bilingual Docs Sync, Controlled Benchmark Proof, and Wave 2 Offline Closeout

**What to build:** Synchronize bilingual public documentation with all Wave 2 capabilities, record controlled offline before/after measurements (`benchmark-checklist`) and runtime proof artifacts, complete code cleanup and dual-axis review, and close out Wave 2 handoff state on `feat/v2-polish`.

**Blocked by:** 01, 02, 03, 04, 05

**Status:** ready-for-agent

- [ ] Bilingual public documentation (`docs/tool-reference.md`, `docs/tool-reference.en.md`, `README.md`, `README_EN.md`) accurately documents `ToolAnnotations`, ephemeral `Session Transcript Cache` (memory-only, credential-partitioned, no negative caching), ASR `notifications/progress` behavior, and `UPSTREAM_RISK_CONTROL` / `Upstream Risk Cooldown` guidance.
- [ ] Controlled, repeatable offline measurements (`benchmark-checklist`) are executed on fixed fixtures and recorded for: (a) `tools/list` serialized bytes and approximate tokens before (25,738 bytes) vs. after (`<= 16,000` bytes), and (b) `Session Transcript Cache` miss vs. hit timing on repeated transcript slicing/keyword queries.
- [ ] Cleanups (`no-comments` and `deslop`) and dual-axis `code-review` (`CODING_STANDARDS.md` + `docs/specs/wave-2-efficiency/spec.md`) are completed with all accepted findings resolved.
- [ ] Full offline gate passes: `npm run verify:local` (with default `<= 16,000` byte ceiling and 12/12 annotations enforced), `npm run test:fake-ip`, and `.scratch/verify-proof-wave2.json` captured via `node scripts/verify-runtime.mjs --proof .scratch/verify-proof-wave2.json`.
- [ ] [PROJECT_STATUS.md](../../../../PROJECT_STATUS.md) and [ROADMAP.md](../../../../ROADMAP.md) are updated to reflect Wave 2 completion on `feat/v2-polish` and preserve the manual pre-release checklist gate before any `git push` or npm publish.
