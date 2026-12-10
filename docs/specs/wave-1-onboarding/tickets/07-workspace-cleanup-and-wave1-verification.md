# 07: Workspace Cleanup, Bilingual Documentation Sync, and Wave 1 Verification Closeout

**What to build:** Clean up the expired local credential file and archive legacy root debug clutter into `.scratch/`, synchronize all bilingual user documentation and runtime verification checks with Wave 1 behavior, and close out Wave 1 with full offline verification proof.

**Blocked by:** 02: State-Aware `SUBTITLE_UNAVAILABLE` and Enhanced `check_bilibili_credentials`, 03: Zero-Port Inline-SVG Browser Preview for Terminal QR Login, 04: Manual Cookie Plain-Language 3-Step Guide, Universal Hidden Paste, and In-Place Recovery, 06: China-Direct ASR Mirrors First, True Single-Connection Resume, and Official SHA-256 Verification

**Status:** done

- [x] Delete `.env.expired-20260908` from the checkout root without reading, logging, or printing its contents.
- [x] Move the 21 untracked/gitignored legacy root debug files (`cookie_expiry_log.md`, `error.log`, `error2.log`, `error3.log`, `npm_error.log`, `help.txt`, `sub_BV1SzPQzpEP8.txt`, `sub_BV1V8PQzbEaJ.txt`, `sub_BV1X8PQztEk5.txt`, `sub_BV1tzPQznEpu.txt`, `subtitle_data.json`, `transcript_output.json`, `get_subtitle.py`, `test-config.js`, `test_cookie_status.ts`, `test_get_subtitle.ts`, `test_login.js`, `test_mcp.js`, `test_subtitle.js`, `test_subtitle_api.ts`, `test_subtitle_full.ts`) into `.scratch/legacy-debug-archive/` while leaving `.harness/`, `harness/`, `strix_runs/`, and `.smithery/` untouched.
- [x] Synchronize `README.md`, `README_EN.md`, `docs/client-setup.md`, `docs/client-setup.en.md`, `docs/tool-reference.md`, and `docs/tool-reference.en.md` to reflect QR-first `setup`, `global_config` hot reload, zero-port QR SVG preview (`b`), manual universal hidden paste, `setup --asr`, domestic mirror + resume + SHA-256 verification, enhanced `check_bilibili_credentials` (`shadowed_sources` + `asr`), and state-aware `SUBTITLE_UNAVAILABLE`.
- [x] Extend `scripts/verify-runtime.mjs` to check that credential-free `setup --asr --non-interactive` exits promptly with an explicit missing-model error when `--asr-model` is omitted. Existing checks cover help, the TTY requirement, and read-only Python preflight.
- [x] Update `PROJECT_STATUS.md` and `ROADMAP.md` to mark Wave 1 completed on `feat/v2-polish` and point Next Action to Wave 2 (while noting the mandatory pre-release 5-minute manual checklist before any push/publish).
- [x] Run `npm run verify:local`, `npm run test:fake-ip`, and `node scripts/verify-runtime.mjs --proof .scratch/verify-proof-wave1.json`; confirm all checks pass with zero secret leaks.
