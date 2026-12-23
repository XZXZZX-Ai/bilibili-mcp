# 02: Upgrade Whisper seeking, unified VAD, and general CTranslate2 import

**What to build:** Make managed and imported `faster-whisper` transcription robust on real-world Bilibili AAC audio and open to any compatible local CTranslate2 Whisper directory without brittle revision locks or redundant disk hashing.

**Blocked by:** 01: Retire legacy debt and repair loopback, subtitle, and schema defects

**Status:** ready-for-agent

[Wave 3 v2 specification](../spec.md) · User stories 2, 3, 8, 11

- [ ] Remove the Windows-only `mandarin` 24-second split branch and misleading NVIDIA CPU-only prompt copy; preserve backward-compatible loading of legacy `profile: "mandarin"` installations as standard `small`, and generalize Windows x64 portable CPython fallback for any managed install when no local Python 3.9+ exists.
- [ ] Replace linear prefix decoding and rigid 1-sample PTS aborts with container keyframe seeking (`backward=True`), bounded codec pre-roll decoding/trimming, ~50 ms AAC timestamp jitter tolerance, and safe handling of resampler flush frames with missing PTS.
- [ ] Unify `faster-whisper` on Silero VAD (`min_silence_duration_ms=500`), automatic language detection, repetition-loop guards (`condition_on_previous_text=False` / bounded thresholds), and 1-second end-duration rounding tolerance in Session Transcript Cache coverage checks.
- [ ] Support importing arbitrary valid local CTranslate2 `faster-whisper` directories (including `medium`, `large-v3-turbo`, Apache-2.0 Chinese fine-tunes, and directories containing `preprocessor_config.json`) via import-time local load/probe verification and fast runtime file-fingerprint (`size` + `mtime`) checks instead of re-hashing full weights twice per request.
- [ ] Recommend CUDA normally when verified ready with genuine speedup evidence, without auto-downloading GPU libraries or claiming speedup from card detection alone.
- [ ] Verify with synthetic resampled/jittered AAC range fixtures, import/cache regression tests, `npm run verify:local`, and `npm run test:fake-ip`.
