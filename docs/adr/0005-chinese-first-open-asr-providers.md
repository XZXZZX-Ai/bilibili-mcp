# ADR 0005: Expand ASR to a Chinese-First ONNX Default and Open Local-First Providers

Status: Accepted on 2026-12-10.

Update (2026-12-12): [ADR 0008](0008-local-only-transcription.md) supersedes the endpoint policy below. Only explicitly configured loopback services are in scope.

Update (2026-12-23): [ADR 0010](0010-ephemeral-asr-worker-and-cpu-chinese-pipeline.md) refines the Wave 3 execution architecture: introducing a dual managed backend (`sherpa-onnx` for pure-CPU Apache-2.0 Chinese recognition alongside `faster-whisper`), retiring private framework-specific Python adapters in favor of loopback `/v1/audio/transcriptions`, and authorizing a parent-bound Ephemeral ASR Worker plus single-slot range-only Session Audio Staging.

## Context

`bilibili-mcp`'s primary audience transcribes Mandarin and bilingual Chinese Bilibili videos, often on consumer laptops without NVIDIA CUDA GPUs. Shipping only `faster-whisper` leaves Chinese accuracy and CPU download/startup footprints suboptimal, while users who already maintain local speech models or local Whisper/ASR servers are forced into duplicate downloads.

## Decision

- Expand Managed Local ASR in Wave 3 behind a provider abstraction, benchmarking lightweight zero-PyTorch CPU-friendly Chinese profiles before freezing the final Wave 3 default menu: `sherpa-onnx` (PyAV audio decoding, no system FFmpeg or PyTorch) with `SenseVoiceSmall` (`int8`) + VAD, `FireRedASR2`, `Qwen3-ASR-0.6B`, and `Fun-ASR-Nano`, plus newly released late-2026 CPU-capable candidates (`Cohere Transcribe 2.0 Nano`, Apache-2.0; `Microsoft VibeVoice-ASR-BitNet`, MIT / `ggml`), while retaining `faster-whisper` for multilingual workloads and verified Windows NVIDIA CUDA setups.
- Support Custom ASR Providers configured exclusively through local user setup/configuration:
  1. Reuse of existing user-supplied local model directories without re-downloading.
  2. OpenAI-compatible `/v1/audio/transcriptions` HTTP endpoints restricted to loopback (`localhost` / `127.0.0.1` / `::1`) by default; whether to also allow user-configured external/cloud APIs (requiring explicit privacy, billing, and content-handling opt-in) will undergo a dedicated security and compliance sign-off at Wave 3 kickoff.
- Preserve strict security separation: MCP tools remain read-only and may never install models, switch ASR engines, or mutate external endpoint URLs or API keys.

## Considered Options

- **Keep `faster-whisper` as the sole engine**: Rejected because Chinese CPU ergonomics and download size trail modern ONNX Chinese models.
- **Replace `faster-whisper` entirely with `sherpa-onnx`**: Rejected because existing users rely on `faster-whisper` multilingual coverage and verified CUDA acceleration.
- **Allow arbitrary remote ASR endpoints by default or via MCP tool parameters**: Rejected to prevent silent audio exfiltration and prompt-injected SSRF.

## Consequences

- `CONTEXT.md` separates `ASR Transcript` into `Managed Local ASR` and `Custom ASR Provider`, and tool outputs must report provenance honestly without claiming remote transcription ran locally.
- Existing `faster-whisper` installations continue to work without forced migration.
- Subprocess cancellation, temporary audio cleanup, and credential redaction invariants remain mandatory across every provider backend.
