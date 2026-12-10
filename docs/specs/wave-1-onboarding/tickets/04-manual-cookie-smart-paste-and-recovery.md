# 04: Manual Cookie Plain-Language 3-Step Guide, Universal Hidden Paste, and In-Place Recovery

**What to build:** Upgrade manual Cookie entry in `setup` (and reuse in `config`) with a plain-language 3-step guide, a universal hidden-paste parser supporting raw `Cookie` headers, multi-line cURL commands, JSON exports, and individual fields, missing-field-only follow-up prompts, and an in-place recovery menu (`r` retry / `q` switch to QR / `Enter` exit) on failure.

**Blocked by:** 01: Seamless `global_config` Hot Reload and QR-First Guidance Unification

**Status:** done

- [x] A pure boundary parser (`parseCredentialPaste`) validates bounded input (rejecting oversized payloads cleanly) and extracts `SESSDATA`, `bili_jct`, and `DedeUserID` from:
  - Raw `Cookie:` header or semicolon/newline-separated cookie strings (ignoring unrelated cookies)
  - Single-line or multi-line DevTools cURL commands (bash, Windows cmd `^`, PowerShell `` ` ``)
  - JSON objects (case-insensitive keys) or browser-extension cookie arrays (`[{ name, value }]`)
  - Single raw field values during targeted missing-field follow-up
- [x] Parser validation enforces the existing strict Cookie character set and positive numeric `DedeUserID` rule without ever echoing raw secret values in errors or diagnostics.
- [x] Interactive manual login in `setup` displays a plain-language 3-step guide, reads pasted input silently (zero echo, supporting multi-line cURL paste cleanly), reports only recognized vs missing field names, and prompts silently only for missing fields.
- [x] When parsing fails, fields are invalid/empty, or `Live Session Verification` rejects the candidate, `setup` preserves existing valid credentials and presents an in-place recovery menu (`r` retry paste / `q` switch back to QR login / `Enter` exit) instead of aborting the command.
- [x] `bilibili-mcp config` reuses the universal hidden paste boundary while maintaining backward compatibility for direct 3-field sequential input.
- [x] Focused parser tests and `setupAuthentication` / `configureCredentials` integration tests cover all 4 formats, partial-field completion, in-place retry, switch to QR, `SIGINT` cancellation, and zero secret echo/leakage.
- [x] Host acceptance passes `npm run verify:local` (54 test files, 1,406 tests passed, build, package contents, and isolated runtime check OK).
