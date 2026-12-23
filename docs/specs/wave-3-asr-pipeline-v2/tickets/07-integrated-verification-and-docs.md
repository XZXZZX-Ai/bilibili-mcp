# 07: Integrated Wave 3 v2 verification and bilingual docs sync

**What to build:** Confirm every upgraded Wave 3 v2 path works end to end across both MCP stdio entry points and CLI commands, and align all bilingual public documentation and handoff records with the delivered behavior.

**Blocked by:** 01: Retire legacy debt and repair loopback, subtitle, and schema defects; 02: Upgrade Whisper seeking, unified VAD, and general CTranslate2 import; 03: Add parent-bound Ephemeral ASR Worker, download-load overlap, and Session Audio Staging; 04: Add Metadata Contextual Biasing and two-stage Chapter-guided budgeting; 06: Integrate managed sherpa-onnx CPU runtime into worker, setup, and budgets

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 1–14

- [ ] Run end-to-end offline integration checks covering onboarding, legacy migration, `sherpa-onnx` CPU default, `faster-whisper` CUDA/CPU and general CTranslate2 import, loopback service fixes, Ephemeral ASR Worker warm reuse and shutdown, Session Audio Staging reuse and cleanup, Metadata Contextual Biasing, Chapter-guided `Smart` budgets, and `tracks_capped` fallback.
- [ ] Pass `npm run verify:local` and `npm run test:fake-ip` with zero regressions, confirming both stdio entry points, JSON-RPC-only stdout, 12 annotated read-only tools, <= 16,000-byte `tools/list`, and zero leaked processes or temporary files.
- [ ] Synchronize bilingual README, client setup, troubleshooting, tool reference, and `PROJECT_STATUS.md` so documented behavior, limits, and deferred items exactly match verified code and measurements.
- [ ] Record final offline acceptance evidence and highlight any remaining manual pre-release live Bilibili checklist items without pushing or publishing without explicit owner authorization.
