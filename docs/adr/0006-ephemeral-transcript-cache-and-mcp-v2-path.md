# ADR 0006: Keep Transcript Caching Memory-Only and Stage MCP v2 + Dual-Mode Adoption

Status: Accepted on 2026-12-10; Wave 2 operational boundaries refined on 2026-12-11.

## Context

`get_video_transcript` currently performs zero memoization, causing follow-up keyword queries or time-range slices on the same Part to re-fetch subtitles or re-run ASR, while duplicating subtitle fetching with `get_video_info`. Meanwhile, the server currently ships `@modelcontextprotocol/sdk@1.30.0` (v1.x maintenance ends ~late January 2027), declares zero MCP `ToolAnnotations`, emits no ASR `notifications/progress` heartbeats, and consumes 25,738 bytes (~6.5k tokens) on every `tools/list` turn (with `get_bilibili_creator_content.outputSchema` alone accounting for 9,965 bytes)—while late-2026 AI clients split between non-terminal MCP hosts (such as Claude Desktop Chat/Cowork) and terminal-native coding agents.

## Decision

- Add strictly bounded, in-memory, per-process **Session Transcript Cache** and same-Part **Singleflight** request coalescing shared between `get_video_transcript` and `get_video_info`, with **zero disk persistence** of fetched video transcripts outside an explicit user-triggered Local Source Export:
  - Cache normalized Part-level raw timed segments (covering verified `subtitle`, `ai_subtitle`, and successful `asr` results) rather than formatted slices, so follow-up range, timestamp, and keyword queries hit memory directly.
  - Partition cache keys by active credential scope (anonymous vs. authenticated account fingerprint) so Wave 1 credential hot-reload never leaks entries across accounts.
  - Enforce hard process budgets (8 MiB total, 32 Parts max, 30-minute TTL, LRU eviction) and **never negative-cache** missing subtitles, description fallbacks, corrupted AI subtitles, or transient errors.
  - Use **reference-counted cooperative cancellation** on shared in-flight work: canceling one waiter detaches only that caller; the underlying network fetch or ASR subprocess aborts only when all waiters cancel. Same-Part concurrent ASR coalesces (preventing false `ASR_BUSY`), while cross-Part ASR retains the single-process cap.
- Stage MCP protocol modernization in two waves rather than a single breaking rewrite:
  1. **Wave 2 (on `@modelcontextprotocol/sdk` v1.x)**:
     - Add explicit `ToolAnnotations` to all 12 tools (`readOnlyHint: true`, `destructiveHint: false`; `openWorldHint: false` for local-only `get_credential_setup_instructions` and `openWorldHint: true` for all network-backed tools).
     - Enforce a **Tool Schema Budget** ceiling of `<= 16,000` bytes (~4,000 tokens, target ~13.5–14.5 KB) locked by `verify:runtime` by streamlining verbose `get_bilibili_creator_content.outputSchema` negation matrices and tightening tool descriptions (retaining concise prompt-injection warnings) without changing runtime tool names, input fields, or output payloads.
     - Bridge full-lifecycle ASR stages (audio download → model load → streaming NDJSON segments) to MCP `notifications/progress` strictly when the caller supplies `_meta.progressToken`, throttled (~2s or stage transitions), strictly monotonic, broadcast to all coalesced waiters with tokens, and redacted of local paths, media URLs, and transcript text.
     - Add dev-only `fast-check` property-based tests (strictly bounded fast budget) guarding 5 pure security/parsing boundaries: BVID/URL extraction & sanitization, media URL / SSRF validation, opaque pagination cursor encode/decode tamper resistance, transcript range slicing & keyword search, and ASR NDJSON parsing & redaction.
  2. **Wave 4 (before v1.x EOL)**: migrate to `@modelcontextprotocol/server` v2.x dual-era stdio (`2026-07-28` + legacy fallback), and evaluate optional read-only CLI content commands, provenance-rich Local Source Export (Markdown/JSON), and a thin companion Skill so terminal agents can avoid resident MCP tool-schema overhead while non-terminal MCP clients remain first-class.

## Considered Options

- **Persist transcript cache to disk across sessions**: Rejected to avoid silently accumulating user viewing history on disk and to honor ADR 0002's non-persistence boundary.
- **Replace MCP with a pure CLI/Skill**: Rejected because desktop and sandboxed AI hosts without local shell access still require MCP as their primary local tool bridge.
- **Jump straight to MCP SDK v2 in Wave 1**: Rejected so onboarding fixes and v1.x efficiency wins ship immediately without mixing protocol migration risk into UX work.

## Consequences

- Repeated transcript slice/query calls within one server session become near-instant without leaving residual transcript files on disk after exit.
- Schema payload size becomes an automated regression gate enforced by Wave 0 runtime verification from Wave 2 onward.
- MCP and CLI remain thin surfaces over shared Bilibili and ASR core modules rather than diverging implementations.
