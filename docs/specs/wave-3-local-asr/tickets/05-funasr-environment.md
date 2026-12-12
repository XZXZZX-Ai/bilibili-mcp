# 05: Reuse an existing FunASR Python environment

**What to build:** Let users select an existing compatible FunASR runtime and original Nano weights without converting, copying or reinstalling them.

**Blocked by:** 04

**Status:** done

[Wave 3 specification](../spec.md) · User stories 5, 6, 15, 16

- [x] Validate user-selected interpreter, dependencies, device and original weight layout with a controlled adapter. Distinguish original model.pt from ONNX exports. No arbitrary script or shell command input.
- [x] Prove an isolated existing-environment transcript works with no package changes, weight download or hard-coded personal paths. A missing dependency yields guidance without automatic repair.
- [x] Label speech boundaries, fixed windows and untimed output accurately. Exercise unsupported navigation, malformed results, cancellation, cleanup and credential isolation.
