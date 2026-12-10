# 06: China-Direct ASR Mirrors First, True Single-Connection Resume, and Official SHA-256 Verification

**What to build:** Upgrade `Managed Local ASR` installation to prefer reputable China-direct mirrors (domestic PyPI + ModelScope) with automatic fallback to official PyPI / Hugging Face and validated user `https://` `PIP_INDEX_URL`/`HF_ENDPOINT`/proxy overrides, implement real single-connection HTTP `Range` resumption in a deterministic `.download-cache` directory, enforce strict full-file official SHA-256 verification on every model artifact, and keep runtime transcription 100% offline.

**Blocked by:** 05: Standalone `setup --asr`, Progressive Device Default, Instant `ASR Preflight`, and Safe Node Heartbeat

**Status:** done

- [x] Install-time subprocess environment (`buildAsrInstallEnv`) is cleanly separated from runtime transcription environment (`buildAsrChildEnv`):
  - Install time honors validated `https://`-only `PIP_INDEX_URL` / `HF_ENDPOINT` (rejecting non-HTTPS or credential-bearing URLs cleanly) and optional proxy vars (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`).
  - Runtime `ASR Transcript` execution strictly sets `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1` and never receives download mirrors or proxy settings (100% offline transcription).
- [x] `installRuntime` tries PyPI indices in order: validated user `PIP_INDEX_URL` (if set) -> domestic reputable PyPI mirrors (Tsinghua TUNA / Aliyun) -> official PyPI (`https://pypi.org/simple`), preserving pinned package specs (`faster-whisper==1.2.1`, `ctranslate2==4.8.0`, `av>=11,<19`) and `--quiet` under the 64 KiB output cap.
- [x] Each allowlisted model (`tiny`, `base`, `small`) defines a pinned file manifest containing exact expected byte sizes and official lowercase SHA-256 hex digests verified against the pinned `Systran/faster-whisper-*` commit revisions.
- [x] Model download runs via a Node-side single-connection HTTPS downloader (no multi-source concurrent range splitting, no extra Python mirror SDKs):
  - Candidate source order: validated user `HF_ENDPOINT` (if set) -> verified China-direct ModelScope direct-file endpoint -> official Hugging Face resolve endpoint.
  - Uses deterministic resume directory `<asrRoot>/.download-cache/<modelKey>-<revision>/` with symlink rejection and `0o700` permissions; preserves `.part` and already-verified files across interruptions so re-running `setup` / `setup --asr` genuinely resumes via HTTP `Range` (`206` append, `200` full rewrite, `416` clean restart).
  - Streams live `downloadedBytes / totalBytes` and active source name to the Node-side heartbeat.
  - Computes full-file SHA-256 on every file; any size or SHA-256 mismatch deletes the corrupted `.part` immediately and fails over to the next candidate source (fail-closed; unverified files are never staged or activated).
  - Cleans up the model's `.download-cache/<modelKey>-<revision>/` only after atomic publication into `models/` and `state.json` succeeds.
- [x] Offline tests with injected `fetch` and mocked `spawnFn` cover domestic mirror success and fallback, tampering rejection, HTTP `206` resume, `200` and `416` recovery, unsafe redirects and endpoint validation, offline transcription environment isolation, and cache retention and cleanup across publication failures and retries. The sandbox ASR and CLI test suite and `npm run build` passed.
- [x] Host verification passes `npm run verify:local` (54 test files, 1,454 tests passed, build, package contents, isolated runtime OK) and `npm run test:fake-ip` (3 test files, 124 tests passed).
