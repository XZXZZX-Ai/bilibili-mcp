# Coding Standards

Use this document for the **Standards** axis of `code-review`; use the active specification under `docs/specs/` (and settled decisions in `docs/adr/`) for the **Spec** axis. Automated checks (`npm run verify:local`: Vitest, `tsc`, package publish guard, and isolated runtime verification) own type checking, unit/integration execution, and packaging checks.

## Architecture and Trust Boundaries

- **Single shared core, thin entry surfaces**: `src/bilibili/` and `src/asr/` own Bilibili API access, subtitle integrity, caching, media fetching, and ASR execution. `src/server/` (MCP) and `src/cli.ts` (CLI) remain thin, validated adapters over that core.
- **TypeScript ESM with Node16 resolution**: keep explicit `.js` relative import specifiers for compiled ESM output under `dist/` and keep all package entry points declared in `package.json` valid.
- **Validate once at the trust boundary**: treat every MCP tool argument, CLI input, pasted Cookie/cURL string, Bilibili API payload, subtitle track, redirect target, and external ASR HTTP response as `unknown`. Validate at the owning boundary and pass typed values inward without repeating redundant checks.
- **Strict stdout purity for MCP**: during MCP server execution (`dist/index.js`), `stdout` is strictly reserved for JSON-RPC protocol frames. Never write diagnostic text, progress prose, or `console.log` to `stdout`; use `stderr` or protocol notifications (`notifications/progress`).
- **Credential and network security**:
  - Redact `SESSDATA`, `bili_jct`, `DedeUserID`, `Cookie` headers, API keys, and sensitive tokens from every error message, log line, MCP response, and test artifact.
  - Preserve Bilibili media URL host allowlists, private-IP blocking, Fake-IP DNS diagnosis, and pinned HTTPS across every redirect hop.
  - Keep ASR installation, engine selection, and Custom ASR Provider configuration strictly inside local CLI/config flows—never allow MCP tools to install software, write config, or target arbitrary remote URLs.
  - Restrict OpenAI-compatible Custom ASR endpoints strictly to explicitly configured loopback hosts (`localhost` / `127.0.0.1` / `[::1]`) with redirect rejection and no proxy escape ([ADR 0008](docs/adr/0008-local-only-transcription.md)). Off-machine LAN and cloud endpoints remain out of scope.
- **Ephemeral transcripts, workers, and audio cleanup**: transcript memoization is strictly bounded in-memory per server process with zero disk persistence outside explicit user-triggered Local Source Export ([ADR 0006](docs/adr/0006-ephemeral-transcript-cache-and-mcp-v2-path.md)). A parent-bound Ephemeral ASR Worker must open no network port and exit automatically on idle TTL, provider/credential change, or parent stdin EOF; single-slot range-only Session Audio Staging must stay credential-isolated in a private temp subdirectory and delete immediately on whole-Part completion, replacement, TTL expiry, or process exit ([ADR 0010](docs/adr/0010-ephemeral-asr-worker-and-cpu-chinese-pipeline.md)). Temporary audio files and ASR subprocesses must never leak on completion, timeout, or abort.
- **Domain terminology**: follow [CONTEXT.md](CONTEXT.md) without introducing casual synonyms for established domain terms (`Video`, `Part`, `Human Subtitle`, `Bilibili AI Subtitle`, `ASR Transcript`, `Managed Local ASR`, `Custom ASR Provider`, `Ephemeral ASR Worker`, `Metadata Contextual Biasing`, `Session Audio Staging`, `Active Speech Budget`).

## TypeScript and Code Simplicity

- **Smallest complete change**: reuse existing modules, keep single-use logic at its call site, and extract helpers only for reuse, complex boundaries, or clarifying a meaningful concept. Avoid speculative wrappers, flags, or frameworks.
- **Type-system discipline (`typescript-best-practices`)**: prefer discriminated unions over optional-field bags, `unknown` over `any`, `satisfies` over widening assertions, and exhaustiveness checks (`const _exhaustive: never = ...`) on union switches. Never silence type errors with unverified `as` casts.
- **Honest error handling**: catch errors only where recovery, cleanup, or actionable error translation belongs. Never swallow failures into empty catches or fake success shapes.
- **Scope guard on speculative hardening**: before expanding scope for a speculative race or edge case without evidence, explain the failure mode, evidence or uncertainty, and complexity cost to the user first.

## Quality Redlines

1. **Zero `vacuously true` assertions**: never rely on `.every(...)` or loop-only assertions in tests without first asserting exact length or `collection.length > 0`. Test observable behavior at public module, CLI, or MCP seams rather than private implementation details.
2. **Invariant and property testing (`fast-check`)**: from Wave 2 onward, critical parsing, redaction, URL/redirect validation, Cookie extraction, and bounded cache/state-machine logic must carry property-based tests alongside targeted regression cases.
3. **Empirical measurements and token budget (`benchmark-checklist`)**: never report a latency speedup, memory reduction, or token savings without controlled, repeatable measurements on the same fixture. From Wave 2 onward, serialized `tools/list` output must stay at or below the enforced byte ceiling (`<= 16,000` bytes / ~4,000 tokens) checked by `scripts/verify-runtime.mjs`.
4. **Clean comments and zero AI slop (`no-comments` + `deslop`)**: remove narrating, obvious, or redundant comments and dead fallback code before review. Encode behavioral invariants in TypeScript types, schema constraints, or regression tests instead of prose comments.
5. **Offline-isolated automated verification**: automated tests and `verify` scripts must run in disposable temp directories with cleared credential environment variables, never reading real user Cookies, mutating real host ASR installs, or hitting live Bilibili endpoints. Keep live Bilibili verification to explicit pre-release manual checklists.
