# 01: MCP `ToolAnnotations`, Schema Budget Reduction (`<= 16,000` Bytes), and Runtime Gate

**What to build:** Add explicit MCP `ToolAnnotations` to all 12 tools, trim serialized `tools/list` payload size from 25,738 bytes to `<= 16,000` bytes (target ~13.5–14.5 KB) without breaking any tool names, input schemas, or runtime output payloads, and enforce both the `<= 16,000` byte `Tool Schema Budget` and 12/12 annotation coverage as default gates in offline runtime verification.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] All 12 tools declare explicit MCP `annotations` with `readOnlyHint: true` and `destructiveHint: false`; `get_credential_setup_instructions` declares `openWorldHint: false`, and all 11 network-backed tools declare `openWorldHint: true`.
- [ ] `get_bilibili_creator_content.outputSchema` drops its redundant `not.anyOf` field-negation matrices while keeping valid structured output schema variants (`additionalProperties: false`) and zero changes to runtime response payloads.
- [ ] Tool and parameter descriptions across the 12 tools are tightened while preserving concise untrusted-Bilibili-data prompt-injection warnings on every Bilibili content tool and all essential usage constraints.
- [ ] Serialized `tools/list` output measures `<= 16,000` bytes (~4,000 tokens; target ~13.5–14.5 KB) with identical tool names and count (12) across both `dist/index.js` and `dist/cli.js`.
- [ ] Offline runtime verification (`scripts/verify-runtime.mjs`) enforces `maxToolsBytes = 16000` by default (still overridable via `--max-tools-bytes`) and fails if `annotatedCount !== toolCount` or any required annotation hint is missing/incorrect.
- [ ] Schema and MCP smoke tests are updated to verify the new annotations, streamlined output schemas, and byte ceiling with zero vacuously true assertions, and `npm run verify:local` passes.
