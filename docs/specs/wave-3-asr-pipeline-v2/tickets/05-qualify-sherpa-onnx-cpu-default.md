# 05: Qualify an Apache-2.0 sherpa-onnx pure-CPU Chinese default

**What to build:** Benchmark verified Apache-2.0 `sherpa-onnx` INT8 Chinese/bilingual candidates in an isolated disposable directory to select one fast, accurate pure-CPU default model with real evidence.

**Blocked by:** None for code dependencies — **explicitly gated on owner authorization to download ~1.1–2.0 GB of candidate ONNX archives before starting**

**Status:** done

**Decision:** [Defer, 2026-12-26](../05-qualification.md). No model qualified.
Done covers only this evaluation. Ticket 06 requires a winner, so both 06
and 07 remain blocked. Unchecked items record missing adoption evidence.

[Wave 3 v2 specification](../spec.md) · User story 1

- [x] Obtain explicit owner go-ahead for isolated candidate downloads; never touch private recordings, live Bilibili APIs/Cookies, or the owner's existing Python/CUDA/Fun-ASR-Nano environments.
- [ ] Verify exact pinned release versions, SHA-256 digests, and OSI-permissive (Apache-2.0 / MIT) code-and-weight licenses for each tested candidate (`FireRedASR2-CTC int8`, `Cohere Transcribe 2.0 Nano int8`, `X-ASR Zipformer zh-en punct int8`, `Qwen3-ASR-0.6B int8`) plus `sherpa-onnx` wheel and VAD artifacts.
  - All four archive hashes matched. Three upstream weight grants remain unverified.
- [ ] Run controlled same-machine CPU comparisons against `faster-whisper small` on permitted synthetic Mandarin, mixed Chinese-English technical terms, long-form audio, and silence controls, measuring cold load, warm `model_reused` repeat, seek/decode, pure inference, end-to-end wall time, peak RSS, punctuation quality, and timestamp anchor error separately.
  - Completed a supplemental same-container comparison with local synthesis. Edge TTS was blocked and Cohere speech inference failed on the pinned wheel.
- [x] Record a dated adopt/defer decision report selecting at most one pure-CPU Chinese default (requiring clear sub-real-time CPU RTF, acceptable punctuation/mixed-language usability, and accurate timestamps) and delete all temporary downloaded archives and experimental venvs upon completion.
