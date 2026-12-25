# Repository Guide

The main Antigravity (`agy`) + Gemini session acts as **Chief Coordinator** ([ADR 0011](docs/adr/0011-antigravity-gemini-chief-coordinator-workflow.md)), while Git-tracked docs remain portable plain Markdown. Check `git status` before editing and preserve unrelated changes. Read [PROJECT_STATUS.md](PROJECT_STATUS.md) for current handoff state, [CONTEXT.md](CONTEXT.md) for product terms, [docs/adr/](docs/adr/) for settled decisions, [CODING_STANDARDS.md](CODING_STANDARDS.md) for code review standards, and [docs/tool-reference.md](docs/tool-reference.md) for public contracts.

## Antigravity + Gemini Chief Coordinator Workflow

Use `ask-dev` as the single entry router for nontrivial work; complete trivial, well-defined edits directly without ceremony. Use `~/.gemini/config/pstack-models.md` (and `swarm{action:"models", all:true}` inside user-invoked `/swarm`) to assign explicit Gemini model and thinking-effort tiers by task complexity (`Gemini Neon (XHigh/High)` for stateful concurrency, subtle media/seeking/security boundaries, architecture, and Spec/Thermo review; `Gemini Carbon (High/Medium)` for standard slices, `no-comments`, and Standards review; `Gemini Hydrogen (Medium/Low)` or `flash` for read-only exploration and fast checks).

1. **Discovery & Specs**: clarify requirements and domain terms with `grill-with-docs` (`grilling` + `domain-modeling`), synthesize approved specs with `to-spec`, and break specs into tracer-bullet vertical slices with `to-tickets` using the local Markdown tracker in [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) (`docs/specs/<feature>/`).
2. **Design & Implementation**: ground unfamiliar subsystems with `how` / `why` and sketch cross-module, stateful, or protocol interfaces first with `architect` (2-candidate Gemini panel `Neon` + `Carbon`). Write TypeScript following `typescript-best-practices`, build new behavior test-first with `tdd` (`vitest`), and fix bugs with failing-before regressions via `pstack-tdd`. Execute slices via `implement` sequentially in the main checkout by default, or coordinate concurrent disjoint slices via user-invoked Antigravity `/swarm` (`workspace: "share"` for authors, landed cleanly onto the active feature branch before `kill`; readers/verifiers on `inherit`).
3. **Review & Verification (Fresh-Context Review + Offline Runtime Gate)**: before finishing a slice, run `no-comments` (loading `comment-sicko` via `define_subagent` from `poteto-mode/references/agents/comment-sicko.md`), `deslop`, and fresh-context dual-axis `code-review` ([CODING_STANDARDS.md](CODING_STANDARDS.md) + active spec); use `thermos` / `interrogate` at high-risk milestones. Verify any latency or token claim with `benchmark-checklist`, and run `npm run verify:local`, `npm run test:fake-ip` (for network/ASR paths), and the isolated runtime driver in [docs/agents/verify.md](docs/agents/verify.md) (`.agents/skills/verify/SKILL.md`).
4. **Autonomy, Handoff & Hard Pause Redlines**: update [PROJECT_STATUS.md](PROJECT_STATUS.md) at wave boundaries and commit each verified slice locally on the active feature branch (`feat/v2-polish`) without extra standalone worktrees. **Always pause for explicit user authorization** before: (a) `git push`, pull requests, tags, or npm/Registry releases; (b) downloading external ASR models or running Ticket 05 qualification; (c) changing public MCP tool contracts or overriding an accepted ADR; (d) irreversible deletion of user data or unapproved global config edits; (e) unresolved black-box failures after 2 equivalent reproductions or product-level spec contradictions.

## Curated Antigravity Skill Roster (`smt --agent agy`)

- **Mounted active skills (25 via `smt --agent agy` + local `verify`)**:
  - Routing & discovery: `ask-dev`, `grill-with-docs`, `grilling`, `domain-modeling`, `how`, `why`
  - Planning & execution: `to-spec`, `to-tickets`, `implement`, `tdd`, `code-review`
  - Craft, architecture & adversarial review (`pstack` + TS): `poteto-mode`, `setup-pstack`, `architect`, `arena`, `interrogate`, `thermos`, `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`, `typescript-best-practices`, `pstack-tdd`, `no-comments`, `deslop`, `benchmark-checklist`, `vitest`
  - Project-local runtime driver: `verify` (authoritative guide in [docs/agents/verify.md](docs/agents/verify.md), Antigravity skill in `.agents/skills/verify/SKILL.md`)
- **Explicitly excluded**: third-party `swarm` (never shadow Antigravity built-in `/swarm`), `implement-spec` (superseded by Chief Coordinator / `/swarm`), legacy `ask-matt`, `setup-matt-pocock-skills`, `bilibili-mcp-memory`, `paseo*`, `triage`, individual `principle-*` hooks, formal TLA+ (`statechart`), project-level `.agents/hooks.json`, and frontend/desktop UI skills.

## Product Boundaries

- Maintain TypeScript ECMAScript modules (ESM) with Node16 resolution, the reusable Model Context Protocol (MCP) server and stdio entry point, and package entry points under generated `dist/`.
- Validate unknown inputs once at their trust boundary; keep process resource ceilings fixed, tool responses bounded and JSON-serializable, and stdout strictly reserved for JSON-RPC during server operation.
- Keep Cookie-backed access through external credentials; redact credentials in errors and logs; never commit or print secrets, and never touch real host Cookies or live Bilibili endpoints during automated verification.
- Preserve media URL validation, pinned HTTPS across every redirect hop, ASR subprocess cancellation/cleanup, and local-only ASR setup/config (MCP tools never install models or mutate ASR configuration).
- Keep Smithery runtime configuration retired and product telemetry excluded (ADR 0003).
