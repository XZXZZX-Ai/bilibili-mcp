# ADR 0006: Keep Transcript Caching Memory-Only and Stage MCP v2 + Dual-Mode Adoption

Status: Accepted on 2026-12-10.

## Context

`get_video_transcript` currently performs zero memoization, causing follow-up keyword queries or time-range slices on the same Part to re-fetch subtitles or re-run ASR. Meanwhile, the server currently ships `@modelcontextprotocol/sdk@1.30.0` (v1.x maintenance ends ~late January 2027), declares zero MCP `ToolAnnotations`, emits no ASR `notifications/progress` heartbeats, and consumes ~25.8 KB (~6.5k tokens) on every `tools/list` turn—while late-2026 AI clients split between non-terminal MCP hosts (such as Claude Desktop Chat/Cowork) and terminal-native coding agents.

## Decision

- Add strictly bounded, in-memory, per-process session memoization and single-flight request coalescing for `get_video_transcript` (and deduplicate overlapping `get_video_info` calls), with **zero disk persistence** of fetched video transcripts outside an explicit user-triggered Local Source Export.
- Stage MCP protocol modernization in two waves rather than a single breaking rewrite:
  1. **Wave 2 (on `@modelcontextprotocol/sdk` v1.x)**: add `ToolAnnotations` (`readOnlyHint: true`, etc.) to all 12 tools, shrink `tools/list` serialized payload to a hard ceiling (≤ 16,000 bytes / ~4,000 tokens) while keeping existing tool names and fields backward-compatible, and bridge ASR NDJSON segment progress to MCP `notifications/progress` heartbeats.
  2. **Wave 4 (before v1.x EOL)**: migrate to `@modelcontextprotocol/server` v2.x dual-era stdio (`2026-07-28` + legacy fallback), and evaluate optional read-only CLI content commands, provenance-rich Local Source Export (Markdown/JSON), and a thin companion Skill so terminal agents can avoid resident MCP tool-schema overhead while non-terminal MCP clients remain first-class.

## Considered Options

- **Persist transcript cache to disk across sessions**: Rejected to avoid silently accumulating user viewing history on disk and to honor ADR 0002's non-persistence boundary.
- **Replace MCP with a pure CLI/Skill**: Rejected because desktop and sandboxed AI hosts without local shell access still require MCP as their primary local tool bridge.
- **Jump straight to MCP SDK v2 in Wave 1**: Rejected so onboarding fixes and v1.x efficiency wins ship immediately without mixing protocol migration risk into UX work.

## Consequences

- Repeated transcript slice/query calls within one server session become near-instant without leaving residual transcript files on disk after exit.
- Schema payload size becomes an automated regression gate enforced by Wave 0 runtime verification from Wave 2 onward.
- MCP and CLI remain thin surfaces over shared Bilibili and ASR core modules rather than diverging implementations.
