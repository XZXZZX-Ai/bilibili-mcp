# Wave 1 Specification: Onboarding & Diagnostics Overhaul (`wave-1-onboarding`)

- **Triage Label:** `ready-for-agent`
- **Target Branch:** `feat/v2-polish`
- **Domain Authority:** [CONTEXT.md](../../../CONTEXT.md), [CODING_STANDARDS.md](../../../CODING_STANDARDS.md), [ADR 0004](../../adr/0004-lean-runtime-agnostic-workflow.md), [ADR 0005](../../adr/0005-chinese-first-open-asr-providers.md), [ADR 0006](../../adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md)

## Problem Statement

New and returning users of the Bilibili `MCP/CLI Capability Layer` hit avoidable friction across onboarding, re-login, diagnostics, and optional `Managed Local ASR` installation:

1. **Outdated manual-first guidance and stale server state**: MCP errors, credential setup instructions, and update hints still point users to the legacy manual `config` command instead of QR-first `setup`. Worse, after a user re-authenticates in a terminal and updates `~/.bilibili-mcp/config.json`, a running MCP server keeps stale in-memory credentials until the host client is manually restarted.
2. **Blind diagnostics and unhelpful subtitle errors**: `check_bilibili_credentials` omits `Credential Shadowing` (`shadowed_sources`) and local `Managed Local ASR` readiness, forcing users and agents to guess why re-login failed or whether `fallback_to_asr` can run. Meanwhile, `SUBTITLE_UNAVAILABLE` blindly tells already-logged-in users to configure Cookies instead of steering them toward local ASR or `setup --asr`.
3. **Brittle QR rendering in narrow terminals**: When a terminal is too small or uses a font that distorts block glyphs, QR login aborts with a terminal error rather than offering a zero-port high-resolution browser preview.
4. **High-friction manual Cookie entry**: Users who fall back to manual Cookie entry must manually hunt down and paste `SESSDATA`, `bili_jct`, and `DedeUserID` one by one without plain-language guidance; any verification mistake aborts `setup` outright with no in-place retry or switch back to QR.
5. **Painful optional ASR installation, especially on mainland China networks**: Installing `Managed Local ASR` requires walking through credential prompts even when already logged in, exposes low-level `auto`/`cpu`/`cuda` choices to beginners, discovers missing Python or disk space only mid-install, runs long silent steps while risking the 64 KiB subprocess output fuse, deletes staging files on failure despite claiming resumability, and depends directly on official Hugging Face / PyPI hosts without domestic mirrors or full-file SHA-256 verification.
6. **Workspace clutter**: An expired local credential file (`.env.expired-20260908`) and legacy root-level debug scripts/logs still sit in the developer checkout root.

## Solution

Deliver a cohesive onboarding, diagnostics, and `Managed Local ASR` setup overhaul across the CLI and MCP surfaces while preserving all security invariants, backward-compatible commands/fields, and 100% offline automated verification:

1. **QR-first guidance and seamless `global_config` hot reload**: Unify MCP error guidance, setup instructions, update hints, CLI messaging, and bilingual docs around QR-first `setup` (keeping `config` and existing JSON keys backward-compatible). Automatically hot-reload `global_config` credentials based on file metadata (`stat`) whenever `env` does not override them and credentials were not explicitly pinned in memory, so re-login takes effect immediately without restarting MCP clients.
2. **State-aware diagnostics and subtitle guidance**: Enrich `check_bilibili_credentials` with `shadowed_sources` and a read-only `asr` readiness summary while preserving strict separation between `Local Readiness Check` and `Live Session Verification`. Make `SUBTITLE_UNAVAILABLE` aware of credential presence, `Managed Local ASR` readiness, `exclude_ai_subtitles`, and description fallback eligibility.
3. **Zero-port inline-SVG QR browser preview**: During terminal QR login, allow pressing `b` in normal terminals—and offer immediate browser preview in narrow TTY terminals—to open a temporary owner-only HTML file containing only an inline SVG QR code (zero local HTTP ports, zero external assets/scripts, zero raw login URL text), automatically deleted across all exit paths.
4. **Plain-language 3-step manual Cookie flow with universal hidden paste and in-place recovery**: Replace rigid 3-field prompting with a clear 3-step guide and a single hidden paste boundary accepting raw `Cookie` headers, multi-line cURL commands, JSON objects/arrays, or single field values. Report only recognized/missing field names (never values), prompt only for missing fields, and offer in-place retry (`r`), switch to QR (`q`), or exit on failure without altering existing valid credentials.
5. **Streamlined `setup --asr`, instant `ASR Preflight`, and safe Node-side heartbeat**: Add `setup --asr` to jump straight to ASR setup/repair, default interactive device selection to `auto` (progressive disclosure, retaining explicit `--asr-device` overrides), run a read-only `ASR Preflight` (Python 3.9+, target directory safety, combined venv + model disk budget) before mutating disk state, and emit periodic Node-side progress heartbeats without loosening the 64 KiB subprocess output cap.
6. **China-direct mirrors first, true single-connection resume, and official SHA-256 verification**: Prefer reputable domestic PyPI mirrors (fallback to official PyPI) and a Node-managed single-connection HTTPS model downloader preferring ModelScope (fallback to official Hugging Face), honoring validated user `https://` `PIP_INDEX_URL`, `HF_ENDPOINT`, and proxy environment variables during installation only while keeping transcription 100% offline (`HF_HUB_OFFLINE=1`). Persist resumable `.part` files keyed by `(modelKey, revision)` for real single-connection HTTP `Range` resumption and enforce strict official SHA-256 verification on every model file before atomic activation.
7. **Local checkout cleanup and full verification**: Remove `.env.expired-20260908` without reading or printing its contents, archive the 21 legacy root debug artifacts into gitignored `.scratch/legacy-debug-archive/`, synchronize bilingual docs and handoff status, and pass full offline verification.

## User Stories

1. As an `Evidence User`, I want MCP credential errors and setup instructions to recommend QR-first `setup`, so that I can authenticate with the Bilibili mobile app instead of copying browser Cookies by hand.
2. As an `Evidence User`, I want my running MCP server to pick up newly saved `~/.bilibili-mcp/config.json` credentials automatically after I finish `setup`, so that I do not have to restart my MCP client after every login refresh.
3. As a `Workflow Integrator`, I want process environment variables (`env`) to keep overriding `global_config` even when `global_config` changes on disk, so that deployment-injected credentials remain deterministic.
4. As a `Workflow Integrator`, I want legacy CLI `config` and existing JSON response keys (such as `update_commands.npx_config` and `next_steps`) to remain intact, so that existing scripts and agent prompts do not break.
5. As an `Evidence User`, I want `check_bilibili_credentials` to tell me when `env` credentials are shadowing my newly saved `global_config` login (`Credential Shadowing`), so that I immediately understand why re-login did not take effect.
6. As an `Evidence User`, I want `check_bilibili_credentials` to include a read-only summary of my local `Managed Local ASR` readiness without mutating anything or probing GPUs over the network, so that my Agent knows whether `fallback_to_asr` is already available.
7. As an `Evidence User` who is already logged in with `Managed Local ASR` ready, I want a `SUBTITLE_UNAVAILABLE` error to tell my Agent to retry with `fallback_to_asr: true` instead of telling me to configure Cookies again.
8. As an `Evidence User` who is already logged in without `Managed Local ASR`, I want a `SUBTITLE_UNAVAILABLE` error to recommend `setup --asr` or `fallback_to_description: true` instead of repeating Cookie setup steps.
9. As an `Evidence User` who excluded `Bilibili AI Subtitle` tracks (`exclude_ai_subtitles: true`) and hit `SUBTITLE_UNAVAILABLE`, I want the error guidance to mention that AI subtitles were excluded and offer turning off `exclude_ai_subtitles` or using `fallback_to_asr`.
10. As an `Evidence User` who is not logged in and hits `SUBTITLE_UNAVAILABLE`, I want the error guidance to prioritize QR-first `setup` because many Bilibili subtitles require login.
11. As an `Evidence User` scanning a QR code in a normal terminal whose font distorts characters, I want to press `b` during polling to open a sharp high-resolution QR code in my local browser.
12. As an `Evidence User` running `setup` in a narrow terminal window, I want the CLI to offer the zero-port browser SVG preview immediately instead of failing with a terminal-size error.
13. As a security-conscious user, I want the QR browser preview to use a temporary owner-only HTML file with inline SVG only—no local HTTP port, no external resources, no scripts, no plain login URL printed to logs/chat—and to be automatically deleted on success, expiry, error, or Ctrl+C.
14. As an `Evidence User` who cannot scan a QR code, I want plain-language 3-step instructions for copying credentials from browser DevTools without needing developer jargon.
15. As an `Evidence User` doing manual Cookie login, I want to paste a full `Cookie:` header, a multi-line DevTools cURL command (bash/cmd/PowerShell), a JSON export, or individual field values into a hidden prompt without any secret characters echoing to the terminal.
16. As an `Evidence User` whose pasted text only contains some of the 3 required fields, I want the CLI to list only which field names were found and which are missing—never echoing values—and prompt only for the missing fields.
17. As an `Evidence User` whose manual paste fails validation or `Live Session Verification`, I want to retry pasting (`r`), switch to QR login (`q`), or exit cleanly without losing my existing valid credentials.
18. As an `Evidence User` who is already logged in and wants to install, switch, or repair `Managed Local ASR`, I want to run `bilibili-mcp setup --asr` without stepping through credential login again.
19. As a beginner installing `Managed Local ASR`, I want interactive setup to default cleanly to automatic device selection (`auto`) without forcing me to understand `cpu` vs `cuda` flags, while still allowing advanced users to pass `--asr-device`.
20. As an `Evidence User`, I want `ASR Preflight` to check Python 3.9+, target directory safety, and combined venv + model disk space within seconds before creating a venv or downloading anything, so that failures happen cleanly with zero disk mutation.
21. As an `Evidence User` waiting on pip install, model download, or device verification, I want periodic safe Node-side progress heartbeats showing stage, elapsed time, and downloaded bytes without ever tripping the 64 KiB subprocess output safety limit.
22. As a mainland China user installing `Managed Local ASR`, I want pip and model downloads to try reputable China-direct mirrors first (domestic PyPI and ModelScope) and automatically fall back to official PyPI / Hugging Face when needed, while honoring my own `https://` `PIP_INDEX_URL`, `HF_ENDPOINT`, or proxy settings.
23. As a security-conscious user, I want every downloaded model file—whether from a domestic mirror, custom `HF_ENDPOINT`, or Hugging Face—to pass strict official SHA-256 and size verification before activation, rejecting and cleaning up corrupted or tampered artifacts.
24. As a user on an unstable connection, I want an interrupted model download to keep its `.part` progress on disk and truly resume via single-connection HTTP `Range` requests on the next `setup` / `setup --asr` run (no multi-source concurrent range grabbing).
25. As a privacy-conscious user, I want normal `ASR Transcript` execution after installation to remain 100% offline (`HF_HUB_OFFLINE=1`, zero download mirror or proxy environment leakage into the transcription subprocess).
26. As a maintainer, I want expired `.env.expired-20260908` removed safely and the 21 scattered legacy root debug files archived into `.scratch/legacy-debug-archive/` while keeping ignored historical directories untouched and passing `npm run verify:local`.

## Implementation Decisions

### 1. Seamless `global_config` Hot Reload & QR-First Guidance Unification
- **Credential Manager state model**: Track the active cached source (`"memory" | "env" | "global_config" | null`) alongside the `stat` signature (`mtimeMs`, `size`, `ino`, `ctimeMs`) recorded when `global_config` was loaded.
  - Precedence remains strictly `env` > explicit `memory` (`setCredentials`) > `global_config`.
  - Whenever `env` credentials are present, always resolve from `env` regardless of disk changes to `global_config`.
  - Explicit `setCredentials(creds)` marks cached source as `"memory"` so calling `saveToFile()` does not implicitly overwrite explicitly pinned in-memory credentials (preserving existing storage isolation invariants and `envOverrides` behavior).
  - When cached source is `null` or `"global_config"`, `getCredentials()`, `getCredentialSource()`, and `getShadowedSources()` check `fs.statSync` on `GLOBAL_CONFIG_FILE`. A newly created file, changed `stat` signature, or deleted file refreshes or clears the cached `"global_config"` value immediately; unreadable/corrupted JSON fails closed to `null` without throwing.
  - `clearCredentials()` resets cached source and `stat` signature to `null`.
- **QR-first guidance & backward compatibility**:
  - Update credential setup instructions, credential next steps, `COOKIE_EXPIRED` wording, update hints, CLI prompts, and bilingual documentation to recommend `npx -y @xzxzzx/bilibili-mcp@latest setup` (QR login recommended, manual Cookie fallback) as the primary action, and note that re-login via `setup` takes effect automatically for `global_config` without needing to restart the MCP client when not shadowed by `env`.
  - Keep CLI `config` working as a supported manual entry point. Keep existing JSON property names (`next_steps`, `next_steps_en`, `next_steps_zh`, `recommended_commands`, `global_install_commands`, `update_commands.npx_config`, etc.) intact; additive fields such as `update_commands.npx_setup` may be added without removing existing keys.

### 2. State-Aware `SUBTITLE_UNAVAILABLE` & Enhanced `check_bilibili_credentials`
- **Shared read-only ASR summary helper**: Extract a pure local-readiness summary builder shared by `doctor` and `check_bilibili_credentials` so both emit identical read-only fields with zero network calls or subprocesses:
  ```ts
  interface LocalAsrSummary {
    status: "not_installed" | "incomplete" | "ready";
    model: "tiny" | "base" | "small" | null;
    device: "cpu" | "cuda" | null;
    compute_type: "int8" | "float16" | null;
    device_readiness: "not_ready" | "migration_pending" | "ready";
    migration_status: "pending" | "completed" | null;
    failure_category: "no_nvidia_gpu" | "cuda_runtime_missing" | "runtime_version_mismatch" | "model_probe_failed" | null;
  }
  ```
- **Enhanced `check_bilibili_credentials` contract**: Keep all existing fields (`configured`, `source`, `logged_in`, `next_steps*`, `security_notes*`) and add:
  - `shadowed_sources: ("env" | "global_config")[]`
  - `asr: LocalAsrSummary`
  - Preserve strict terminology and behavior: `asr` and `shadowed_sources` reflect a `Local Readiness Check`, whereas `logged_in` reflects `Live Session Verification`. When `shadowed_sources.length > 0` and `!logged_in` (or when `env` shadows `global_config`), include explicit bilingual next steps warning about `Credential Shadowing` (check process env vars or project `.env`) without printing any secret values.
- **State-aware `SUBTITLE_UNAVAILABLE` decision matrix**: Pass local context (`credentialsConfigured`, `asrStatus`, `asrDeviceReadiness`, `excludeAiSubtitles`, `fallbackToDescriptionAvailable`) into structured error construction when `NoSubtitleError` is handled:
  - `!credentialsConfigured`: prioritize QR-first `setup` (subtitles frequently require login), plus optional description fallback when eligible.
  - `credentialsConfigured && asrStatus === "ready"` (including `ready` or auto-migratable v1 `migration_pending`): do **not** ask the user to configure Cookies; direct the Agent to retry `get_video_transcript` with `fallback_to_asr: true`, plus `exclude_ai_subtitles: false` hint if AI subtitles were excluded, and optional description fallback when eligible.
  - `credentialsConfigured && asrStatus !== "ready"`: do **not** repeat Cookie setup; advise installing/repairing `Managed Local ASR` via `npx -y @xzxzzx/bilibili-mcp@latest setup --asr` (outside MCP) or retrying with `fallback_to_description: true` when eligible (plus `exclude_ai_subtitles: false` hint when excluded).

### 3. Zero-Port Pure Inline-SVG QR Browser Preview
- **Temporary preview artifact**:
  - Generate an inline `<svg>` directly from the `qrcode-generator` matrix (no external CSS/JS/images, no `<script>`, strict `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">`, and **no plain-text display of the raw scan URL**).
  - Create the preview file inside `os.tmpdir()` with an unpredictable UUID filename (`bilibili-mcp-qr-<uuid>.html`), exclusive creation (`wx`), and `0o600` permissions. Never bind any TCP/HTTP port.
  - Open the file via OS-native launcher with `shell: false` (Windows: `explorer.exe` or `rundll32.exe url.dll,FileProtocolHandler` with validated local path; macOS: `open`; Linux: `xdg-open`), injectable for offline testing.
- **Terminal adaptation & interaction**:
  - Non-TTY `stdin`/`stdout` continues to fail with `QrLoginError("terminal")`.
  - Normal TTY with sufficient columns/rows: render terminal QR as today and print a short hint (`按 b 在浏览器中打开高清二维码，Ctrl+C 取消`). Listen in non-blocking raw mode during polling; pressing `b`/`B` opens (or re-opens) the single preview file for the current QR attempt without regenerating the QR code.
  - Narrow TTY (columns/rows below terminal QR threshold): instead of throwing `QrLoginError("terminal")` immediately, create and open the zero-port inline-SVG HTML preview and continue polling (allowing `b` to reopen if closed). If browser launch fails in narrow-terminal mode, surface a clear `QrLoginError("terminal")` instructing the user to enlarge the terminal or switch to manual Cookie.
- **Strict cleanup**: Always restore TTY raw mode and delete the temporary HTML file in `finally` on login success, expiry, network/protocol error, browser error, or `AbortSignal`/`SIGINT`. Never log or print the login URL or `qrcode_key`.

### 4. Manual Cookie Plain-Language 3-Step Guide, Universal Hidden Paste & Recovery
- **Pure paste parser boundary (`parseCredentialPaste`)**:
  - Input: `unknown` (validated as bounded string, e.g., ≤ 64 KiB to prevent memory abuse).
  - Returns a discriminated result containing extracted partial or complete `{ sessdata?, bili_jct?, dedeuserid? }`, recognized field names, missing field names, and format validation feedback (strict Cookie character set check and positive integer check for `DedeUserID`), **never embedding raw secret values in error messages**.
  - Supported formats:
    1. Raw Cookie string / `Cookie:` header (`SESSDATA=...; bili_jct=...; DedeUserID=...`, tolerating quotes, whitespace, unrelated cookies, and URL-safe cookie tokens).
    2. Multi-line or single-line DevTools cURL commands (bash `-H 'cookie: ...'` / `-b '...'`, Windows cmd `^` escapes, PowerShell `` ` `` continuations and `-Headers`).
    3. JSON object (`{"SESSDATA": "...", ...}` case-insensitive key matching) or browser extension cookie array (`[{"name": "SESSDATA", "value": "..."}]`).
    4. Single raw field value fallback when filling one specific missing field.
- **Interactive flow & hidden input**:
  - Show a concise plain-language 3-step guide (1. 浏览器打开并登录 bilibili.com → 2. 按 F12 打开开发者工具 → 网络(Network) → 任意请求复制 Cookie 或复制为 cURL → 3. 在下方隐身粘贴，输入不回显).
  - Read paste silently (zero echo). Support multi-line cURL pasting cleanly (buffer pasted lines silently and complete either when all 3 fields are detected or on blank-line confirmation, while respecting `SIGINT`/`AbortSignal`).
  - **Fill only what is missing**: Display only recognized vs missing field names (never values), then prompt silently for each missing field individually.
  - **In-place recovery**: If parsing yields invalid/missing fields or `Live Session Verification` (`verify(candidate)`) rejects the candidate (or fails transiently), keep existing credentials intact, show a redacted explanation, and prompt: `r. 重新粘贴 / q. 改用扫码登录 / Enter. 退出`.
  - Reuse the same smart-paste parser inside `bilibili-mcp config` while keeping sequential 3-field entry working seamlessly.

### 5. `setup --asr`, Progressive Device Default, Instant `ASR Preflight` & Safe Node Heartbeat
- **CLI surface**:
  - Add `--asr` option to `bilibili-mcp setup`: skips credential login/verification and jumps directly to `Managed Local ASR` installation/repair/reconfiguration (requires interactive TTY unless combined with `--non-interactive`).
  - Progressive disclosure in interactive `setup` and `setup --asr`: prompt for model (`tiny` / `base` / `small [推荐，Enter 默认]`), and default execution device preference to `auto` without asking beginners an extra `auto`/`cpu`/`cuda` menu step. Allow explicit `--asr-device <auto|cpu|cuda>` on `setup --asr` (and `setup`) for power users who want to force `cpu` or `cuda`, while keeping `--non-interactive --asr-model ... [--asr-device ...]` fully backward-compatible.
- **Read-only `ASR Preflight` (`runAsrPreflight`)**:
  - Runs before creating any directory, venv, or downloading files; performs zero disk mutations.
  - Validates and returns structured findings:
    1. Target root safety (if root exists, must be a real directory, never a symlink; nearest existing ancestor must be inspectable/writable).
    2. Python 3.9+ availability (respecting `BILIBILI_ASR_PYTHON`).
    3. Combined free disk space on the target filesystem: `venvRuntimeBudgetBytes` (e.g., 512 MiB conservative estimate when venv needs creation/rebuild) + `modelInstallBudgetBytes(modelSpec)` (only when model download is required; subtracting already-verified partial bytes if resuming).
  - On preflight failure, emit concise Chinese remediation steps and exit non-zero with zero disk changes.
- **Node-side safe heartbeat**:
  - Keep `MAX_INSTALLER_OUTPUT_BYTES = 64 * 1024` intact as a hard subprocess fuse.
  - Wrap long-running installation phases (venv creation, pip install, model download, device verification) with a Node-side timer heartbeat (e.g., every 5s, cleared in `finally`) invoking `onStage` with elapsed seconds, current stage, and—during model download—live source name plus `downloadedMB / totalMB` progress. Never increase subprocess verbosity to drive progress.

### 6. China-Direct Mirrors First, True Single-Connection Resume & Official SHA-256 Verification
- **Strict environment isolation (Install vs Runtime)**:
  - Keep default `buildAsrChildEnv` strictly offline/minimal for `transcription.ts`, adding `HF_HUB_OFFLINE: "1"` and `TRANSFORMERS_OFFLINE: "1"` during transcription so runtime ASR never performs network calls or inherits download mirrors/proxies.
  - Introduce an install-only environment builder (`buildAsrInstallEnv`) that validates and passes through optional user proxy vars (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`) and validated `https://`-only `PIP_INDEX_URL` / `HF_ENDPOINT` overrides. Reject non-`https://` custom mirror URLs (or URLs containing embedded credentials) with a clear redacted error.
- **PyPI domestic mirror chain (`installRuntime`)**:
  - Candidate order:
    1. Validated user `PIP_INDEX_URL` (if set, tried first).
    2. Domestic reputable PyPI mirror(s) (primary: Tsinghua TUNA `https://pypi.tuna.tsinghua.edu.cn/simple`; secondary: Aliyun `https://mirrors.aliyun.com/pypi/simple/`).
    3. Official PyPI (`https://pypi.org/simple`).
  - Try candidates sequentially with bounded per-attempt timeouts; keep pinned package versions (`faster-whisper==1.2.1`, `ctranslate2==4.8.0`, `av>=11,<19`) unchanged and pass `--quiet` so stdout/stderr stay well below 64 KiB.
- **Node-side single-connection resumable model downloader with official SHA-256 verification**:
  - Pin an explicit file manifest (filename, exact expected byte size, official lowercase SHA-256 hex digest) for each allowlisted model (`tiny`, `base`, `small`) matching the pinned `Systran/faster-whisper-*` commit revision in `src/asr/state.ts`. (Before implementing Ticket 06, verify exact upstream file lists, SHA-256 digests, and ModelScope mirror parity against public primary sources.)
  - **Source fallback chain** (all strictly `https://`, single-connection sequential file download—never concurrent multi-source range splitting):
    1. Validated user `HF_ENDPOINT` override (if set, using standard HF resolve path for the pinned repo + revision).
    2. China-direct ModelScope public file endpoint (when verified exact-SHA-256 repo mirror exists for that model).
    3. Official Hugging Face resolve endpoint (`https://huggingface.co/<repo>/resolve/<revision>/<file>`).
  - **True resumable download cache**:
    - Store in-progress downloads in a deterministic, safe cache directory inside the managed ASR root: `<asrRoot>/.download-cache/<modelKey>-<revision>/` (reject symlinks at every segment, owner-only `0o700`).
    - For each manifest file:
      - If finalized verified file already exists in the resume dir and matches exact size + SHA-256, skip download.
      - If `<file>.part` exists with `0 < size < expectedBytes`, send a single-connection `GET` with `Range: bytes=<size>-`. On `206 Partial Content` with valid matching `Content-Range`, append; on `200 OK`, truncate and rewrite from byte 0; on `416` or oversized bytes, discard `.part` and retry cleanly from 0.
      - Enforce per-file `expectedBytes` hard ceiling and total model budget while streaming. Emit byte-level progress events to the Node-side heartbeat.
      - After download finishes, compute full-file SHA-256; if exact size or SHA-256 mismatches, delete the corrupt `.part`, mark that source failed for this file, and fail over to the next candidate source. Never publish an unverified file.
      - On overall installation interruption/network failure, **preserve** valid `.part` and verified files in `.download-cache/<modelKey>-<revision>/` so re-running `setup` / `setup --asr` genuinely resumes.
      - Once all manifest files are verified, move/copy into `.models-staging-<uuid>` for `validateModelInstallTree` + `verifyDeviceReadiness` + atomic swap into `models/`, and delete the model's `.download-cache/<modelKey>-<revision>/` only after atomic publication succeeds.

### 7. Local Workspace Cleanup & Bilingual Documentation Sync
- Delete `.env.expired-20260908` directly without reading or printing its contents.
- Move the 21 untracked/gitignored legacy root debug files (`cookie_expiry_log.md`, `error.log`, `error2.log`, `error3.log`, `npm_error.log`, `help.txt`, `sub_BV1SzPQzpEP8.txt`, `sub_BV1V8PQzbEaJ.txt`, `sub_BV1X8PQztEk5.txt`, `sub_BV1tzPQznEpu.txt`, `subtitle_data.json`, `transcript_output.json`, `get_subtitle.py`, `test-config.js`, `test_cookie_status.ts`, `test_get_subtitle.ts`, `test_login.js`, `test_mcp.js`, `test_subtitle.js`, `test_subtitle_api.ts`, `test_subtitle_full.ts`) into `.scratch/legacy-debug-archive/`, leaving `.harness/`, `harness/`, `strix_runs/`, and `.smithery/` untouched.
- Update bilingual README, client setup, and tool reference docs to document QR-first `setup`, `setup --asr`, zero-port QR preview (`b`), manual universal paste, hot reload, enhanced `check_bilibili_credentials`, state-aware `SUBTITLE_UNAVAILABLE`, and domestic ASR mirror/SHA-256/resume behavior.

## Testing Decisions

- **Observable behavior only**: Test public module, CLI, and MCP seams without asserting private helper internals. Enforce zero `vacuously true` assertions (always assert exact lengths or `length > 0` before iterating).
- **100% offline & credential-isolated**: Every test runs with disposable temp directories, cleared `BILIBILI_*` env vars, synthetic tokens, and injected fetch/spawn/opener/clock stubs—never touching real host Cookies, live Bilibili endpoints, or real host ASR directories.
- **Modules & prior art**:
  - Credential hot reload & shadowing: extend prior art in `tests/credentials-storage.test.ts` and `tests/credential-guidance.test.ts`.
  - MCP credential tools & state-aware `SUBTITLE_UNAVAILABLE`: extend prior art in `tests/server-credential-tools.test.ts` and `tests/server-error-next-steps.test.ts`.
  - QR zero-port SVG preview & cleanup: extend prior art in `tests/qr-login.test.ts` and `tests/setup-qr.test.ts`.
  - Manual universal paste & recovery: new focused unit test for `parseCredentialPaste` plus integration cases in `tests/setup-auth.test.ts` and `tests/credentials-storage.test.ts`.
  - `setup --asr`, `ASR Preflight`, heartbeat, domestic mirrors, HTTP `Range` resume, SHA-256 verification, and offline transcription isolation: extend prior art in `tests/asr-installer.test.ts`, `tests/asr-installer-process.test.ts`, `tests/cli-asr-reuse.test.ts`, `tests/cli.test.ts`, and `tests/asr-transcription.test.ts`.
  - Runtime gate: extend `scripts/verify-runtime.mjs` (verify `setup --asr` help/isolated behavior) and run `npm run verify:local` plus `npm run test:fake-ip`.

## Out of Scope

- MCP `ToolAnnotations`, `tools/list` schema compression (`<= 16,000` bytes), ASR `notifications/progress` streaming, in-memory transcript memoization, `-352`/412 circuit breaker, and `fast-check` property suites (Wave 2).
- `sherpa-onnx` / new Chinese ASR engines, local model directory reuse, and OpenAI-compatible `Custom ASR Provider` endpoints (Wave 3).
- MCP SDK v2 migration, read-only CLI content commands, `Local Source Export`, and companion Skill packaging (Wave 4).
- Multi-source concurrent range splitting ("multi-mirror multi-thread grabbing"), automatic NVIDIA driver/CUDA installation, or allowing MCP tools to install models or mutate ASR configuration.
- Removing ignored historical directories (`.harness/`, `harness/`, `strix_runs/`, `.smithery/`).

## Further Notes

- Ticket 06 requires an explicit one-time primary-source verification of official SHA-256 digests for the pinned `Systran/faster-whisper-{tiny,base,small}` revisions and verification of whether ModelScope hosts byte-identical mirrors before hardcoding manifest digests. If any model lacks a byte-identical ModelScope mirror, the manifest still enforces exact official SHA-256 verification and cleanly falls back to the next verified `https://` source.
- Per project Git boundaries, verified slices may be committed locally on `feat/v2-polish`, while `git push`, PR creation, tagging, and npm publishing remain strictly gated on explicit user authorization and the 5-minute pre-release manual checklist in [docs/agents/verify.md](../../agents/verify.md).
