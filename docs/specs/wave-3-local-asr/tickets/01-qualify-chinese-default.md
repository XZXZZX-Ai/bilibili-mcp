# 01: Qualify a Chinese laptop profile

**What to build:** Give users a defensible installation recommendation by comparing a complete Chinese recognition path against the existing default on a small permitted sample set.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Wave 3 specification](../spec.md) · User stories 1, 3, 4

- [ ] Record exact model, conversion, decoder, runtime versions and applicable distribution terms. Separate code and weight permissions. Flag unresolved terms as a blocker to distribution.
- [ ] Assess sherpa-onnx with SenseVoiceSmall INT8 first. Exercise compressed audio through decode, segmentation, Chinese output and time navigation. Compare with faster-whisper small on the same authorized Chinese, mixed technical and long-form inputs. Use a short silence control.
- [ ] Separate cold startup, warm recognition, decoding, peak memory, disk/download size and total time. Record hardware, threads, accuracy examples and navigation errors. Claim a GPU advantage only with comparable device trials. Record missing coverage explicitly.
- [ ] Record a dated adopt, reject or defer decision and Python-free versus managed runtime trade-off. Unknown rights or inadequate timing preserve the current default. Ticket 03 needs an eligible candidate, not just a closed study.
