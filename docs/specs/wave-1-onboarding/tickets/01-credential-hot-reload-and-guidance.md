# 01: Seamless `global_config` Hot Reload and QR-First Guidance Unification

**What to build:** Make a running MCP server pick up newly saved `~/.bilibili-mcp/config.json` credentials automatically without requiring an MCP client restart (while preserving `env` override precedence and explicit in-memory `setCredentials` isolation), and unify all MCP errors, setup instructions, update hints, and CLI prompts to recommend QR-first `setup` while keeping legacy `config` and existing JSON keys backward-compatible.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] When no `env` credentials are active and credentials were not explicitly pinned via `setCredentials()`, `CredentialManager` tracks the loaded `global_config` file `stat` signature and hot-reloads credentials automatically when `config.json` is newly created, atomically replaced, or deleted.
- [x] When `env` credentials are present, `env` always wins over any `global_config` changes on disk; when `setCredentials()` was called explicitly, `saveToFile()` still preserves the pinned in-memory credentials (existing storage tests stay green).
- [x] Corrupted, partial, or unreadable `config.json` during hot reload fails closed to `null` without throwing unhandled errors or leaking secret values.
- [x] `get_credential_setup_instructions`, `check_bilibili_credentials` next steps, `COOKIE_EXPIRED` structured errors, `bilibili/http` expired messages, `check_mcp_update` guidance, and CLI `check` / `config` hints all recommend QR-first `npx -y @xzxzzx/bilibili-mcp@latest setup` as primary guidance while keeping the CLI `config` command and existing JSON response keys backward-compatible.
- [x] Guidance clearly notes that updating local `global_config` via `setup` takes effect automatically without restarting the MCP client unless shadowed by environment variables.
- [x] All secret-redaction checks pass with zero Cookie values in responses, errors, or logs, and `npm run verify:local` passes.
