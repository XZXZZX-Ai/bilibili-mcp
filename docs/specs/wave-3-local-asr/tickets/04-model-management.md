# 04: Discover, import and manage compatible models

**What to build:** Give users one local menu for installation, discovery, manual import, switching, diagnostics, a test, repair and removal.

**Blocked by:** 02

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 2, 5, 8

- [ ] Start with a supported format. Scan only known locations or the chosen directory. Reject incomplete, wrong-format or unsafe inputs before activation. Do not execute discovered code.
- [ ] Show ownership and capabilities. Prove zero redundant weight downloads on successful import and keep a working selection on failed switch or repair.
- [ ] Exercise a local test and a transcript after switching. Removing a recommendation preserves existing configurations. Unlinking or disconnecting never modifies user assets.
- [ ] Test removal in disposable directories including shared files, links and path escapes. Only confirmed owned files can be removed. Imported assets remain byte-identical.
