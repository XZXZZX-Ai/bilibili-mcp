# Repository Guide

The active assistant handles development directly in a runtime-agnostic, single-writer workflow. Check `git status` before editing and preserve unrelated changes. Read [PROJECT_STATUS.md](PROJECT_STATUS.md) for current handoff state, [CONTEXT.md](CONTEXT.md) for product terms, [docs/adr/](docs/adr/) for settled decisions, [CODING_STANDARDS.md](CODING_STANDARDS.md) for code review standards, and [docs/tool-reference.md](docs/tool-reference.md) for public contracts.

## Runtime-Agnostic Matt + pstack Workflow

Use `ask-dev` as the single entry router for nontrivial work; complete trivial, well-defined edits directly without ceremony. Do not bind work to one AI client or model.

1. **Discovery & Specs (Matt Pocock)**: clarify requirements and domain terms with `grill-with-docs` (`grilling` + `domain-modeling`), synthesize approved specs with `to-spec`, and break specs into tracer-bullet vertical slices with `to-tickets` using the local Markdown tracker in [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) (`docs/specs/<feature>/`).
2. **Design & Implementation (Matt + pstack)**: for cross-module, stateful, or protocol changes, sketch interfaces first with `architect`. Write TypeScript following `typescript-best-practices`, build new behavior test-first with `tdd` (`vitest`), and fix bugs with failing-before regressions via `pstack-tdd`. Work slices sequentially via `implement` / `implement-spec`.
3. **Review & Verification (Dual-Axis + Offline Runtime Gate)**: before finishing a slice, run `no-comments` and `deslop`, run dual-axis `code-review` ([CODING_STANDARDS.md](CODING_STANDARDS.md) + active spec), verify any latency or token claim with `benchmark-checklist`, and run `npm run verify:local` plus the isolated runtime driver in [docs/agents/verify.md](docs/agents/verify.md).
4. **Handoff & Git Boundaries**: update [PROJECT_STATUS.md](PROJECT_STATUS.md) at wave boundaries. Work sequentially on one feature branch directly inside the main checkout—do **not** create extra git worktrees by default; if a temporary worktree is ever created, remove it immediately with `git worktree remove` after merge or abandonment. Commit only verified task changes locally on the active feature branch. Pushing (`git push`), creating pull requests or tags, and publishing releases always require explicit user authorization.

## Curated Lean Skill Roster

- **Mounted active skills (17, synchronized via `smt`)**:
  - Routing & discovery: `ask-dev`, `grill-with-docs`, `grilling`, `domain-modeling`
  - Planning & execution (Matt): `to-spec`, `to-tickets`, `implement`, `implement-spec`, `tdd`, `code-review`
  - Craft & quality (pstack + TS): `architect`, `typescript-best-practices`, `pstack-tdd`, `no-comments`, `deslop`, `benchmark-checklist`, `vitest`
  - Project-local runtime driver: `verify` (authoritative copy in [docs/agents/verify.md](docs/agents/verify.md), thin local wrapper in `.claude/skills/verify/SKILL.md`)
- **On-demand skills (invoke only when triggered)**: `create-verification-skill`, `maintain-verification-skill`, `reframe`, `blast-radius`, `diagnosing-bugs`, `secret-scanning`, `security-review`, `unslop`, `how`, `why`, `pstack-teach`, `ketchup`, `git-local-commit`, `git-publish`, and milestone-only `interrogate` / `thermos`.
- **Explicitly excluded**: legacy `ask-matt`, `setup-matt-pocock-skills`, `bilibili-mcp-memory`, `paseo*`, `triage`, default `/poteto-mode` multi-model fan-out, individual `principle-*` hooks, formal TLA+ (`statechart`), and frontend/desktop UI skills.

## Product Boundaries

- Maintain TypeScript ECMAScript modules (ESM) with Node16 resolution, the reusable Model Context Protocol (MCP) server and stdio entry point, and package entry points under generated `dist/`.
- Validate unknown inputs once at their trust boundary; keep process resource ceilings fixed, tool responses bounded and JSON-serializable, and stdout strictly reserved for JSON-RPC during server operation.
- Keep Cookie-backed access through external credentials; redact credentials in errors and logs; never commit or print secrets, and never touch real host Cookies or live Bilibili endpoints during automated verification.
- Preserve media URL validation, pinned HTTPS across every redirect hop, ASR subprocess cancellation/cleanup, and local-only ASR setup/config (MCP tools never install models or mutate ASR configuration).
- Keep Smithery runtime configuration retired and product telemetry excluded (ADR 0003).
