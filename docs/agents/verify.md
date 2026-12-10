# Runtime Verification Guide (`bilibili-mcp`)

This is the authoritative, runtime-agnostic verification guide for Antigravity, Claude Code, and Codex. All automated checks run **100% offline in a disposable temp directory**—never reading host Bilibili Cookies, mutating real host ASR installs, or hitting live Bilibili APIs.

## 1. Standard Automated Verification Gate

Run the full gate after every code change:

```bash
npm run verify:local
```

This executes four checks in order:
1. `npm test` — full Vitest unit and integration suite.
2. `npm run build` — clean `dist/` wipe + TypeScript ESM compilation (`tsc`).
3. `node scripts/verify-local.mjs` — `npm pack --dry-run` guard ensuring zero private files/secrets leak and every declared package entry point exists.
4. `npm run verify:runtime` (`node scripts/verify-runtime.mjs`) — offline isolated runtime driver against built `dist/cli.js` and `dist/index.js`:
   - Verifies `dist/cli.js --help`, `dist/cli.js doctor --json` (asserts clean `needs_credentials`, `credentials.source === "none"`, `asr.status === "not_installed"`, exit code `1`), and `dist/cli.js setup --non-interactive` (fails cleanly without hanging).
   - Launches real `dist/index.js` and `dist/cli.js` over stdio in an empty temp `HOME`/`USERPROFILE`, sends JSON-RPC `initialize` → `notifications/initialized` → `tools/list`, asserts **100% stdout JSON-RPC purity**, checks tool counts match across both entry points, and reports serialized `tools/list` bytes and approximate tokens.
   - Deletes the disposable temp directory automatically in `finally` and terminates any timed-out child by exact PID.

## 2. Capturing Proof Artifacts & Enforcing Token Ceiling

Write a persistent sanitized JSON proof artifact (survives temp cleanup; keep under gitignored `.scratch/`):

```bash
node scripts/verify-runtime.mjs --proof .scratch/verify-proof-YYYY-MM-DD.json
```

Enforce the Wave 2+ schema budget ceiling (`<= 16,000` bytes / ~4,000 tokens):

```bash
node scripts/verify-runtime.mjs --max-tools-bytes 16000 --proof .scratch/verify-proof-YYYY-MM-DD.json
```

## 3. Fake-IP DNS Matrix Check

When changing network, redirect pinning, or ASR audio fetch code, also run:

```bash
npm run test:fake-ip
```

## 4. Pre-Release 5-Minute Manual Human Checklist (Live Bilibili Boundary)

Automated checks intentionally stop before live Bilibili credentials and audio downloads. Before authorizing `git push` or an npm release, run these live checks manually on your own machine:

1. **QR / Cookie Setup**: run `node dist/cli.js setup`, verify QR login (and Wave 1 `b` local HTML preview / manual paste fallback), then confirm `node dist/cli.js check` reports valid login without printing secrets.
2. **Transcript & Guidance**: query one public Chinese Bilibili video via your MCP client (`get_video_info` / `get_video_transcript`) and verify readable Chinese guidance and evidence links.
3. **Local ASR Fallback (when ASR changed)**: transcribe one short video without CC subtitles via `fallback_to_asr: true` and verify progress reporting and clean temporary file removal.
