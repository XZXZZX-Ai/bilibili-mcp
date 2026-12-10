# 03: Zero-Port Inline-SVG Browser Preview for Terminal QR Login

**What to build:** Upgrade terminal QR login so users in normal terminals can press `b` during polling—and users in narrow TTY terminals are immediately offered browser preview—to open a high-resolution pure inline-SVG temporary HTML file with zero local HTTP ports and guaranteed automatic deletion across every exit path.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Generating a QR preview writes an owner-only (`0o600`, exclusive `wx`) temporary HTML file under `os.tmpdir()` containing only an inline `<svg>` QR matrix, strict CSP (`default-src 'none'; style-src 'unsafe-inline';`), zero `<script>` tags, zero external URLs, and no plain-text display of the raw Bilibili login URL.
- [ ] Opening the preview uses OS-native launching with `shell: false` (never binds a local HTTP port) and is injectable for deterministic offline testing.
- [ ] In a normal-sized TTY terminal, terminal QR renders as before with a concise `b` browser-preview hint; pressing `b`/`B` during polling opens (or reuses) the single preview file without regenerating the QR session.
- [ ] In a narrow TTY terminal whose columns/rows cannot fit the terminal QR, login automatically offers/opens the zero-port browser SVG preview and polls normally instead of immediately failing; if browser launch fails in a narrow terminal, it falls back cleanly to `QrLoginError("terminal")` with actionable recovery choices.
- [ ] Non-TTY environments still fail closed with `QrLoginError("terminal")`.
- [ ] Temporary HTML preview files are always removed and TTY raw mode is always restored on success, expiry, network/protocol error, browser launch error, and `AbortSignal`/`SIGINT`, with zero login URL or `qrcode_key` leaks in logs or stdout.
- [ ] Offline unit and integration tests cover normal `b` press, repeated `b` reuse, narrow-terminal preview, launcher failure fallback, and all cleanup paths, and `npm run verify:local` passes.
