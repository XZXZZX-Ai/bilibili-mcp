# Chinese recognition qualification · 2026-12-12

## First candidate

Defer general installation of **SenseVoiceSmall INT8 (2024-07-17)**.
The [model card](https://huggingface.co/FunAudioLLM/SenseVoiceSmall)
and [conversion license](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/blob/2365baeacb507f821a0c8120fcee3d484dba7a07/LICENSE)
point to FunASR. The [weight agreement](https://github.com/modelscope/FunASR/blob/58830eca4012644aac0c3218c3ccc7d98f003fda/MODEL_LICENSE)
covers derivatives, requires credit and model names, and contains
reference/learning language in §3. The favorable interpretation linked
by the [MIT code repository](https://github.com/QwenAudio/SenseVoice#license)
was [marked provisional](https://github.com/QwenAudio/SenseVoice/issues/334#issuecomment-5083546605).
[Confirmation remains open](https://github.com/QwenAudio/SenseVoice/issues/334#issuecomment-5463240506).
This leaves the scope of production use unresolved. An upstream download
would avoid bundling a copy but would leave the usage terms in effect.

The [export](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/blob/2365baeacb507f821a0c8120fcee3d484dba7a07/export-onnx.py)
uses dynamic QUInt8 and does not pin the source revision. The
[pinned converted files](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07)
list 239,233,841 bytes for `model.int8.onnx` (SHA-256
`c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`)
and 315,894 for tokens. Original paper accuracy cannot qualify this export.

[sherpa-onnx 2.0.4](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/LICENSE)
is Apache-2.0. Its [Node package](https://registry.npmjs.org/sherpa-onnx-node/2.0.4)
lists optional native binaries for Windows x64/ia32/arm64 and Linux and
macOS x64/arm64. This establishes packaging targets only. A deployment
also needs AAC decoding, voice activity detection (VAD), time mapping
and per-platform binary checks. The [Windows x64 build](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/cmake/onnxruntime-win-x64.cmake)
references ONNX Runtime 1.28.2. Do not infer the version of a loaded
DLL from this build recipe.

## Matched alternative

Use the existing [small conversion](https://huggingface.co/Systran/faster-whisper-small/blob/536b0662742c02347bc0e980a01041f333bce120/README.md)
and compare current automatic language detection to explicit Mandarin
with [bundled Silero VAD and timestamp restoration](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/faster_whisper/transcribe.py).
Hold model, beam size 5, device, decoder and samples fixed. Check whether
Mandarin and mixed technical speech remain usable, silence is rejected
and search links reach speech. A new profile must earn its recommendation.
Identical weights imply no weight size advantage.

[OpenAI Whisper](https://github.com/openai/whisper#license), the conversion,
[faster-whisper 1.2.1](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/LICENSE),
[CTranslate2 4.8.0](https://github.com/OpenNMT/CTranslate2/blob/v4.8.0/LICENSE),
[Silero VAD 6](https://github.com/snakers4/silero-vad/blob/v6.0/LICENSE)
and [ONNX Runtime](https://github.com/microsoft/onnxruntime/blob/v1.29.0/LICENSE)
use MIT terms. Preserve copyright and permission notices if redistributing,
including [third-party terms](https://github.com/microsoft/onnxruntime/blob/v1.29.0/ThirdPartyNotices.txt).
[PyAV](https://github.com/PyAV-Org/PyAV/blob/v18.1.0/LICENSE.txt) has
BSD-3-Clause terms. Its wheels include [FFmpeg](https://ffmpeg.org/legal.html)
with build-dependent obligations. For the measured PyAV Windows wheel,
the seven loaded libraries (avcodec, avdevice, avfilter, avformat,
avutil, swresample, swscale) each reported LGPL version 3 or later
through their own `*_license()`. The codec configuration included
`--enable-shared` and `--enable-version3`, with neither GPL nor nonfree
enabled. Direct upstream installation only. Block redistribution of
binaries pending matching source, build flags and patches, applicable
license copies and notices, library replacement rights and review of
linked components against [FFmpeg's checklist](https://ffmpeg.org/legal.html).
These checks do not cover other wheels or the fixture encoder.

## Measurement protocol

Use locally synthesized Mandarin, with 1 s leading silence and 1.2 s
between clips. Include a technical mixed-language passage (Python,
CPU, API, JSON and numbers), five seconds of silence and a repeated
sequence. Measure onset link errors against known inserted positions.
Time decoding, cold process and load, inference through final segment,
warm repeat, and peak working set independently. Keep model acquisition
separate from per-request media costs. No private recordings or live
Bilibili traffic. Repeat clips test drift, not lecture diversity.

### Reproduction details and costs

Windows x64 on one Core i7-14650HX (16 physical, 24 logical cores),
16,790,925,312 bytes of RAM, GeForce RTX 5060 Laptop (8,151 MiB,
driver 592.19). One recognizer at a time, four recognizer threads,
OMP 4, MKL and OpenBLAS 1. Development and fixture tests continued
during some runs. CPython 3.13.7, NumPy 2.5.2, PyAV 18.1.0 with
libavcodec 62.28.102. Resample the first audio stream to mono 16 kHz
signed 16-bit samples, then divide by 32768 into float32. The benchmark
used whole arrays. The product needs bounded decoding for long Parts.

- SenseVoice used sherpa-onnx and core **2.0.4** Windows CPython 3.13
  wheels, local ONNX Runtime DLL 1.28.2, automatic language, inverse
  text normalization and [Silero v5.1.2](https://github.com/snakers4/silero-vad/tree/v5.1.2).
  Feed 512 samples at a time, minimum silence 500 ms, flush and timestamp
  the recognized speech spans from the VAD offsets. VAD SHA-256
  `2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f`,
  token SHA-256
  `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc`.
  ONNX, tokens and VAD (2,327,524 bytes) took 53.39, 2.41 and
  1.15 s to fetch. Wheels of 18,346,926 and 2,837,009 bytes took 11.2
  and 1.69 s. Installed libraries occupied 57,391,589 bytes in addition
  to models and decoder. No full precision SenseVoice comparison.
- Whisper used **small**, revision
  `536b0662742c02347bc0e980a01041f333bce120`, local verified
  CTranslate2 weights (four files, 486,212,372 bytes, zero downloaded),
  faster-whisper 1.2.1, CTranslate2 4.8.0, ONNX Runtime 1.29.0.
  CPU INT8 and CUDA FP16 describe compute modes of the same distribution.
  Installed files attributed to PyAV, NumPy, faster-whisper, CTranslate2
  and ONNX Runtime alone occupied at least 234 MB combined. This excludes
  Python, transitive dependencies and GPU libraries. No fresh model
  transfer time was measured. The GPU initially failed to load
  `cublas64_12.dll`. Only the study process used an existing compatible
  library directory. Clean GPU installation remains unverified.
- Classic used automatic language and no VAD. Mandarin used
  `language="zh"`, `vad_filter=True`, `min_silence_duration_ms=500`,
  `word_timestamps=True`, with speech segments exposed for navigation.
  Both used beam 5. Synthetic Mandarin by Microsoft Huihui Desktop,
  leading and trailing quiet samples trimmed to 20 ms from the first
  and last absolute sample above 250. FFmpeg 9.1 encoded 48 kb/s AAC.
  The Chinese M4A (18.304 s) and mixed MP4 (15.552 s) each contained
  two clips. The longer M4A interleaved them four times (128.192 s).
  No original or synthesized recording is shipped.

The four inserted starts are located using 今天, Python (including the
pyython spelling), 数据/數據 and API, case insensitive. A hit requires a
segment containing the term with start error under 7 s. Error statistics
exclude misses. Original clip boundaries serve as the reference. No word-level manual alignment was performed. A miss can reflect a fused cue, recognition error or
omission. The study has no human-rated word accuracy score.

### Observations

Each of five rounds rotated the starting order of the same five
configurations. One new Python process per configuration, Chinese then
mixed. Process wall time includes imports, model loading, decoding,
inference through the final segment, serialization and exit. It excludes
upstream video requests, installation and parent-side file management.
System disk and library caches were not flushed. Times below are
component medians in seconds. Peaks are median peak process working sets
in MiB, excluding GPU memory. CPU is summed process CPU time during
recognition. Synthetic results were identical within each configuration
over five rounds.

| Path | Wall median (min–max) | Startup (load only) | Decode | Chinese / mixed inference | CPU | Peak | Mean / max onset error, s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SenseVoice CPU | 4.554 (3.101–11.027) | 1.916 (1.661) | 0.066 | 0.673 / 1.537 | 8.688 | 383 | 0.026 / 0.061 |
| Classic CPU | 94.987 (91.086–99.278) | 2.947 (2.630) | 0.104 | 48.039 / 43.671 | 309.688 | 707 | 0.812 / 1.209 |
| Mandarin CPU | 60.332 (55.354–65.131) | 2.577 (2.266) | 0.090 | 30.105 / 26.784 | 200.750 | 707 | 0.205 / 0.340 |
| Classic GPU | 48.084 (46.224–50.043) | 2.290 (1.952) | 0.115 | 42.888 / 2.068 | 43.406 | 830 | 0.812 / 1.209 |
| Mandarin GPU | 48.725 (46.298–53.661) | 2.141 (1.817) | 0.109 | 43.632 / 2.175 | 44.047 | 859 | 0.220 / 0.340 |

All short paths located 4/4 anchors. In a separate first / repeat
inference pair on the same Chinese clip in a single process, seconds
were 0.660 / 1.151, 48.078 / 47.454, 31.918 / 30.157, 40.305 / 2.428,
42.413 / 2.639 in table order. The production process exits per job.
GPU cold single-clip overhead matters. Do not promise GPU savings on
a short request. No GPU measurement for SenseVoice or for long inputs.

The reference 二叉树的遍历 became 二叉树的便利 with SenseVoice and
二叉数的便利 with Mandarin CPU. SenseVoice produced `pyython`. Mandarin CPU preserved Python 3.12, CPU, 32, API and JSON,
with some traditional Chinese. Classic and Mandarin GPU rendered
the version as 3.1.2. Verify names, numbers and quotations against audio.
In a 5.056 s silence control SenseVoice and both Mandarin paths returned
no text. Classic GPU returned “You”. The combined Classic CPU control
entered silence at 87.916 s and hit a 300 s watchdog after a prior
120 s timeout. No CPU output for that control was scored.

| 128.192 s M4A, one CPU trial each | Wall / decode / inference, s | Peak MiB | Segments | Starts located | Mean / max error on hits, s |
| --- | ---: | ---: | ---: | ---: | ---: |
| SenseVoice | 18.839 / 0.077 / 16.802 | 390 | 24 | 14/16 | 0.021 / 0.070 |
| Classic | 209.253 / 0.100 / 206.060 | 707 | 23 | 8/16 | 2.959 / 5.777 |
| Mandarin uninterrupted | 333.648 / 0.089 / 330.658 | 1,041 | 16 | 10/16 | 0.340 / 1.313 |
| Mandarin bounded | 192.385 / 0.098 / 189.239 | 706 | 23 | 15/16 | 0.356 / 3.039 |

SenseVoice dropped the I in two occurrences of API. Uninterrupted
Mandarin omitted three 今天 and three API phrases. Repeat with identical
input and options, splitting at the midpoint of the last VAD gap at
least 12 s into a 24 s lookahead, else at 24 s. Process a final block
of up to 24 s intact. Reset context per block and add the original start
offset to each segment. Starts were 0, 22.240, 41.424, 64.016, 85.808
and 104.992 s. All 16 terms appeared, one 数据 in a merged segment
starting 8.13 s early. The window strategy leaves both short samples
unchanged. Continuous speech can straddle a forced boundary. These
results do not establish quality on diverse lectures or hour-long media.

### Packaging gate and decision · 2026-12-12

**Adopt small with bounded Mandarin speech segments for the Windows
x64 CPU setup path in ticket 03**. The short pair improved both median
process time and anchor errors over the classic CPU path. The longer
control found 15/16 anchors under the stated definition, including the
last API. Silence yielded no evidence. The result supports a Mandarin
preset for a beginner willing to wait. It cannot establish real-time
operation, a universal language default or a speedup across hardware.
Keep automatic-language small, tiny, base and existing installations.
Use Mandarin only on an explicit setup choice, with the same model
hashes. Distinguish choices in the session cache.

Windows x64 [CPython 3.13.18 install-only stripped](https://github.com/astral-sh/python-build-standalone/releases/tag/20261211),
[distribution and licensing notes](https://gregoryszorc.com/docs/python-build-standalone/main/running.html).
Fetched the upstream 22,421,509 byte archive in 8.38 s. Verified the
GitHub release SHA-256
`4a00e4412e88a7fd2ca85331432f975f1da007e125b304a36c5b21a7a443bdfc`
before extraction by system tar. The extracted 63,853,857 bytes include
the upstream license file. The isolated interpreter created a working
copy-based virtual environment with pip 26.3.1. Keep the archive's
license notices in place and fetch directly after user selection.
The recognition study used the existing 3.13.7 environment.
Ticket 03 must exercise the packaged path end to end before offering it.

Use the bounded Node subprocess and the same validated JSON stream for
this managed runtime. Python-free SenseVoice remains deferred on weight
terms, and the Python binding comparison does not verify the npm binding.
No arm64, macOS or Linux native package was installed. Do not add a
second native dependency chain to the server for an unqualified model.

### Separate existing-environment check

Fun-ASR-Nano-2512 was not a candidate for automatic installation.
The local [original checkpoint](https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/tree/272c57b82523ada6fd87095e955f8e29100979ab)
matched all ten pinned SHA-256 checks, including a 1,971,149,431-byte
model.pt. No copying, package changes or model downloads. With FunASR
1.4.15 and the existing CUDA environment, the first adapter attempt
failed at the optional FFmpeg subprocess probe (Windows error 1816).
Disabling optional subprocesses kept the single-process limit intact.
The next attempt exceeded 180 s. Three diagnostic snapshots during
a separate 152 s run were in Qwen weight initialization. Both timed
out children exited and their temporary directories were removed.
Neither run contributes to the comparative timing tables. Reuse
requires an actual successful local trial. This checkpoint has no
trained CTC alignment tensors. Only fixed windows are offered.

An isolated diagnostic that skipped random initialization and planned a
strict memory-mapped load also failed during the move to CUDA
(`torch.AcceleratorError: CUDA error: out of memory`). No GPU latency,
transcript quality or device recommendation can be inferred for Nano
on this machine. The experiment did not establish which memory pool
was decisive. No resource limit was raised.

### Packaged comparison · 2026-12-12

Ticket 03 used the verified local copy of the Astral archive and four
verified local model files as the installer transport. No live Bilibili
traffic. The runtime installation used PyPI. A Windows package file
ending in `DeprecatedNodeIndexAndKernelDefHash.py` failed with errno 2
at a path length of 260 with long paths disabled. Moving the same wheel
to a 219-character installation path succeeded. With a shorter random
staging name and bytecode compilation disabled, the original deep
destination then passed. The installation elapsed 101.20 s, including
2.55 s for the cached Python deployment, 66.23 s for wheels and 8.37 s
for local weight staging. The remainder included the CPU probe and
publication. Downloading uncached weights would add transfer time.
An earlier failed attempt took 173.81 s including fallbacks and cleanup.

CPython 3.13.18 matched all five measured package versions. Installed
runtime 318,455,025 bytes, weights 486,212,372 and retained archive
22,421,509 bytes. Preflight allowed 1,988,821,780 bytes including
staging. These are file lengths, not filesystem allocation. The 18.304 s
M4A took 18.941 s through the production recognition path including
local fixture copy, model load, decode and cleanup. It returned three
segments including 今天 at 0.66 s and 数据 at 10.14 s. A separate
128.192 s run took 92.355 s. It contained all anchor terms but found
only 14/16 within 7 s. Two 数据 starts were about 8.13 s early within
merged cues. Both runs emitted download, model load, transcription and
completion progress and removed temporary audio. The single trials
cannot isolate a performance effect from packaging or concurrent load.

For the first merged cue the word trace ended 32。 at 16.62 s and
began 數據 at 18.14 s. Split a segment where successive word times
have at least 1 s of silence, only when the words reproduce the entire
segment text. Otherwise keep the original cue. Rerunning the same M4A
through the installed runtime yielded 24 speech segments and **16/16**
starts, mean absolute error 0.15 s, maximum 0.36 s. Wall time was
82.382 s. Temporary media was removed and all four stages were observed.
This single post-fix run verifies the navigation regression on these
16 boundaries. It does not establish a latency improvement. The original
short and long tables describe the pre-split study.
