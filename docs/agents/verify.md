# Runtime Verification Guide (`bilibili-mcp`)

This is the authoritative verification guide for `bilibili-mcp` (paired with the Antigravity project skill in `.agents/skills/verify/SKILL.md`, while remaining readable plain Markdown for any environment). All automated checks run **100% offline in a disposable temp directory**—never reading host Bilibili Cookies, mutating real host ASR installs, or hitting live Bilibili APIs.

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
   - Launches real `dist/index.js` and `dist/cli.js` over stdio in an empty temp `HOME`/`USERPROFILE`, sends JSON-RPC `initialize` → `notifications/initialized` → `tools/list`, asserts **100% stdout JSON-RPC purity**, checks that the 12 tool definitions match across both entry points, validates each tool annotation, and enforces the default 16,000-byte serialized `tools/list` ceiling. The driver also reports approximate tokens.
   - Deletes the disposable temp directory automatically in `finally` and terminates any timed-out child by exact PID.

## 2. Capturing Proof Artifacts & Enforcing Token Ceiling

Write a persistent sanitized JSON proof artifact (survives temp cleanup; keep under gitignored `.scratch/`):

```bash
node scripts/verify-runtime.mjs --proof .scratch/verify-proof-YYYY-MM-DD.json
```

The Wave 2 schema budget defaults to 16,000 bytes, or about 4,000 tokens. To set the limit explicitly, pass `--max-tools-bytes`.

```bash
node scripts/verify-runtime.mjs --max-tools-bytes 16000 --proof .scratch/verify-proof-YYYY-MM-DD.json
```

Run the offline cache benchmark after building. It uses the built transcript entry point, a synthetic 2,000-segment fixture, and the production request start interval.

```bash
node scripts/benchmark-transcript-cache.mjs > .scratch/benchmark-transcript-cache-YYYY-MM-DD.json
```

## 3. Fake-IP DNS Matrix Check

When changing network, redirect pinning, or ASR audio fetch code, also run:

```bash
npm run test:fake-ip
```

## 4. Pre-Release 5-Minute Manual Human Checklist (Live Bilibili Boundary)

Automated checks intentionally stop before live Bilibili credentials and audio downloads. Before authorizing `git push` or an npm release, run these live checks manually on your own machine:

1. **QR / Cookie Setup**: run `node dist/cli.js setup`, verify QR login (and Wave 1 `b` local HTML preview / manual paste fallback), then confirm `node dist/cli.js check` loads credentials without printing secrets. Verify `logged_in` separately with the `check_bilibili_credentials` tool in the matching client.
2. **Transcript & Guidance**: query one public Chinese Bilibili video via your MCP client (`get_video_info` / `get_video_transcript`) and verify readable Chinese guidance and evidence links.
3. **Local ASR Fallback (when ASR changed)**: transcribe one short video without CC subtitles via `fallback_to_asr: true` and verify progress reporting and clean temporary file removal.
