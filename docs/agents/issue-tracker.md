# Issue Tracker: Local Markdown (Active Development) + GitHub (External)

Active specifications and vertical-slice tickets for internal development waves live as **Git-tracked local Markdown** under `docs/specs/<feature>/`. Public GitHub Issues in `XZXZZX-Ai/bilibili-mcp` are reserved strictly for external user bug reports, questions, and release tracking.

## Local Markdown Layout (for `to-spec`, `to-tickets`, `implement` / `/swarm`)

```text
docs/specs/<feature-slug>/
├── spec.md                     # Produced by `to-spec`
└── tickets/
    ├── 01-<slice-slug>.md      # Produced by `to-tickets` (one ticket per file)
    ├── 02-<slice-slug>.md
    └── ...
```

### Conventions

- **`to-spec`**: write or update `docs/specs/<feature-slug>/spec.md` using the spec template and terminology from `CONTEXT.md`.
- **`to-tickets`**: write one file per tracer-bullet vertical slice under `docs/specs/<feature-slug>/tickets/<NN>-<slug>.md`, numbered from `01` in dependency order. Record blocking edges explicitly with `**Blocked by:**` and track state via `**Status:** ready-for-agent | in-progress | done`.
- **`implement` / Chief Coordinator (`/swarm`)**: work the frontier (tickets whose blockers are all `done`), landing each verified ticket cleanly onto the active feature branch. Check off acceptance criteria and mark the ticket `**Status:** done` in the same local commit once verified.
- **`code-review`**: resolve the **Spec** axis against `docs/specs/<feature-slug>/spec.md` (and the active ticket file) and the **Standards** axis against `CODING_STANDARDS.md`.
- **Handoff summary**: keep [PROJECT_STATUS.md](../../PROJECT_STATUS.md) up to date at wave boundaries so any fresh Antigravity session (or external contributor) can resume immediately.

## GitHub Issues (External Only)

- Do **not** mirror internal wave tickets to GitHub Issues unless the user explicitly asks to publish an issue.
- For an external bug report or user request filed on GitHub, fetch the full issue body and comments via `gh` before acting; do not close, label, or comment remotely without user authorization.
- **PRs as a request surface: no.** External pull requests are not part of an automated triage queue.
- Never include Cookie values, tokens, `.env` contents, or private credentials in any spec, ticket, issue, or comment.
