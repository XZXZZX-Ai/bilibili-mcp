# ADR 0011: Standardize Active Development on Antigravity + Gemini Chief Coordinator Workflow

Status: Accepted on 2026-12-25 (amends [ADR 0004](0004-lean-runtime-agnostic-workflow.md)).

## Context

[ADR 0004](0004-lean-runtime-agnostic-workflow.md) maintained parallel skill mounts across three AI clients (Antigravity, Claude Code, and Codex). In practice, multi-client parity created redundant directory junctions and stale client folders, left the project `verify` skill under `.claude/skills/verify/` invisible to Antigravity, omitted `pstack` Antigravity mappings and model overrides, and left `implement-spec` contradicting the repository's branch hygiene rules. The repository owner decided to run active development exclusively on **Antigravity (`agy`) + Gemini** with the main session acting as **Chief Coordinator**.

## Decision

- **Single actively maintained runtime with plain-Markdown public docs**: Standardize active development tooling on Antigravity (`agy`) + Gemini via `smt --agent agy` (`.agents/.smt-skills/` + `.agents/skills.json`), project-local `.agents/skills/verify/SKILL.md`, and machine-local `~/.gemini/config/pstack-models.md`, with **zero** project-level `.agents/hooks.json`. Keep Git-tracked project documentation (`AGENTS.md`, `CONTEXT.md`, `CODING_STANDARDS.md`, `PROJECT_STATUS.md`, `docs/specs/`, `docs/adr/`, `docs/agents/`) as portable plain Markdown so external contributors or future tool changes remain unblocked.
- **Chief Coordinator autonomy & explicit Gemini model/effort tiering**: For approved specs and tickets, the main Antigravity session acts as Chief Coordinator—owning exploration, interface sketching, subagent or `/swarm` delegation, dual-axis review, offline verification, and per-slice local commits on the active feature branch. When coordinating Antigravity's built-in `/swarm` (user-invoked) or `invoke_subagent`, check live model availability and quota first (`swarm{action:"models", all:true}` inside `/swarm`) and assign explicit Gemini model + thinking-effort tiers by task complexity:
  - **Flagship high/xhigh reasoning** (`Gemini Neon (XHigh)` / `(High)`): stateful concurrency, IPC/worker lifecycle, subtle media/seeking/PTS math, security boundaries, architecture candidates, root-cause debugging, and Spec/Security/Thermo review.
  - **Frontier balanced** (`Gemini Carbon (High)` / `(Medium)`): bounded feature and refactor slices, `no-comments` / Standards review, synthesis, and documentation updates.
  - **Fast lightweight** (`Gemini Hydrogen (Medium)` / `(Low)` or `flash`): read-only codebase exploration (`how explorer`, `why investigators`), mechanical diff/log checks, and verification helper runs.
  - Fall back to the nearest available Gemini tier or `inherit` when a tier is unavailable or out of quota.
- **Workspace & skill hygiene**:
  - Sequential single-checkout execution remains the default for single-session work. Under user-invoked `/swarm`, concurrent code-editing workers use `workspace: "share"` with disjoint file ownership and land verified changes onto the active feature branch (`feat/v2-polish`) before `kill`; readers and verifiers stay on `inherit`.
  - Retire `implement-spec` from the mounted roster and never mount the third-party `swarm` skill so Antigravity's built-in `/swarm` is never shadowed.
  - Load `pstack` named reviewers (`comment-sicko`, `thermo-nuclear-*`) on demand via Antigravity's `define_subagent` from their mounted skill references rather than modifying global plugins.
- **Single-family anti-blindspot gates**: Compensate for single-vendor (Gemini-only) execution with fresh-context independent reviewers (parallel Standards + Spec `code-review`, `no-comments`, `deslop`, milestone `thermos`), TDD/regression failing-before proof, and deterministic offline gates (`npm run verify:local`, `npm run test:fake-ip`, `fast-check`, `scripts/verify-runtime.mjs`).
- **Five hard pause redlines (always require explicit owner approval)**:
  1. `git push`, pull requests, tags, or npm / MCP Registry releases;
  2. Downloading external ASR model archives or starting Ticket 05 CPU model qualification;
  3. Changing public MCP tool contracts or overriding an accepted ADR;
  4. Irreversible deletion of user data or unapproved edits to global config outside the repository;
  5. Unresolved black-box failures after two equivalent reproductions, or product-level spec contradictions.

## Considered Options

- **Keep three-client parity (Antigravity + Claude Code + Codex)**: Rejected because unused `.claude/` and `.codex/` directories drifted, hid `verify` from Antigravity, and added ongoing sync overhead without active Claude/Codex usage.
- **Commit `.agents/` configs and add project `.agents/hooks.json`**: Rejected to keep user-local skill mounts out of Git and avoid synchronous Windows `cmd /c` hook latency on every tool call.
- **Package `pstack` reviewers as a global Antigravity plugin**: Rejected as unnecessary cross-project surface when `define_subagent` loads the exact reviewer prompts on demand.

## Consequences

- `verify` and all 25 active `smt --agent agy` skills work natively in Antigravity App and CLI with zero missing-runtime mappings.
- Multi-ticket waves (such as Wave 3 v2 Tickets 01–04) can run continuously under user-invoked `/swarm` with per-worker Gemini model and thinking-effort selection while respecting strict offline verification and the five pause redlines.
- Public repository docs stay clean Markdown without locking external readers to Antigravity; the 5-minute manual live-Bilibili pre-release checklist in [docs/agents/verify.md](../agents/verify.md) remains unchanged.

## 2026-12-26 Addendum: Portable Cloud Codex Execution for Self-Contained Wave Slices

- **Scope without re-introducing multi-client mounts**: Local active development remains standardized on Antigravity (`agy`) + Gemini with zero committed `.codex/` or `.agents/` mounts. Self-contained wave tickets (starting with Wave 3 v2 Tickets 05–07) may be delegated to GitHub-backed Cloud Codex working directly from the Git-tracked plain-Markdown docs (`AGENTS.md`, `CODING_STANDARDS.md`, `CONTEXT.md`, `docs/adr/`, `docs/specs/`, `docs/agents/verify.md`).
- **Sequential commits & fresh-context Codex review**: Execute tickets in Cloud Codex targeting `feat/v2-polish` (either one ticket per PR or a sequential single-session chain such as Tickets 05 → 06 → 07 with one clean commit per ticket). Compensate for single-vendor execution via fresh-context Codex review subagents (Standards + Spec + Security/Concurrency/Windows static boundary checks) before committing each slice / finalizing the PR.
- **Ticket 05 cloud benchmark & conservative calibration**: Ticket 05 may run in a temporary internet-enabled Cloud Codex task (only when explicitly authorized in the task prompt), comparing candidates against `faster-whisper small` on the same cloud container CPU, recording Linux cloud vCPU results with an explicit unverified Windows boundary, and deleting all temporary downloads/venvs before committing Ticket 05. If no candidate passes the qualification gate, stop after Ticket 05 with an honest Defer report. When continuing straight into Tickets 06 and 07 in the same session, keep all Ticket 06/07 tests strictly offline and calibrate Ticket 06's initial pure-CPU `Smart` cap conservatively from the same-machine speedup ratio pending the owner's pre-merge local Windows single-winner spot-check.
- **Local Windows verification gate**: Keep `.github/workflows/verify.yml` Linux-only; before merging any Cloud Codex PR into `feat/v2-polish`, pull locally on Windows, run the single-winner Windows CPU spot-check (for Ticket 05/06), and pass `npm run verify:local` and `npm run test:fake-ip`.
