# ADR 0004: Adopt a Lean Runtime-Agnostic Matt + pstack Workflow

Status: Accepted on 2026-12-10; active runtime standardization amended on 2026-12-25 by [ADR 0011](0011-antigravity-gemini-chief-coordinator-workflow.md) (Antigravity + Gemini primary runtime while keeping Git-tracked docs plain Markdown).

## Context

Commit `1d900a0` retired the repository's 71,000-line Python Harness, vendor-bound adapters, and `docs/agent-memory/` logs because orchestration overhead outweighed product value. Delivering the next four optimization waves reliably across multiple AI clients (Antigravity, Claude Code, Codex) still requires clear quality redlines, cross-session handoff state, and automated runtime verification—without rebuilding a heavy control plane.

## Decision

- Keep the workflow runtime-agnostic and single-writer: work sequentially on one local feature branch (defaulting to the main checkout with zero extra worktrees; if a temporary worktree is ever created, remove it immediately after merge or abandonment).
- Track active specifications and tracer-bullet tickets as Git-tracked local Markdown under `docs/specs/<feature>/` alongside a one-page `PROJECT_STATUS.md` handoff card; reserve GitHub Issues strictly for external user bugs, questions, and release tracking.
- Combine Matt Pocock's discovery/slicing loop (`grill-with-docs`, `to-spec`, `to-tickets`, `implement`/`implement-spec`, `tdd`, dual-axis `code-review`) with curated pstack craft skills (`architect`, `typescript-best-practices`, `pstack-tdd`, `no-comments`, `deslop`, `benchmark-checklist`, and a Wave 0 `verify` driver generated via `create-verification-skill`), routed through `ask-dev`.
- Enforce project invariants through `CODING_STANDARDS.md` and offline isolated runtime verification (`npm run verify:local` including schema token measurement, MCP stdio purity, and isolated CLI smoke).
- Keep local commits per verified slice authorized on the active feature branch while keeping `git push`, pull requests, tags, and npm releases strictly gated on explicit user approval.

## Considered Options

- **Restore a repo-local Python orchestration harness / Paseo lock-in**: Rejected for high maintenance cost and single-runtime fragility.
- **Mirror every internal wave slice to public GitHub Issues**: Rejected because internal vertical-slice churn pollutes the public tracker and slows cross-client iteration.
- **Run full multi-model `/poteto-mode` panels on every edit**: Rejected as default due to multiplied token cost; heavy panels (`interrogate`, `thermos`) remain explicit on-demand milestone tools.

## Consequences

- Any AI client can resume the active wave by reading `AGENTS.md`, `PROJECT_STATUS.md`, `CODING_STANDARDS.md`, and the active folder under `docs/specs/`.
- Automated verification stays 100% offline and credential-isolated; live Bilibili QR login, Cookie paste, and audio transcription checks remain an explicit pre-release human checklist.
