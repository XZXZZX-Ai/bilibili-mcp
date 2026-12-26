# Wave 3 v2 · CPU Chinese qualification · 2026-12-26

**Defer. No winner.** Keep the current recognition choices and `Smart`
pre-download caps (120 s CPU, 600 s verified CUDA or loopback). Stop
after [Ticket 05](tickets/05-qualify-sherpa-onnx-cpu-default.md). Tickets
06 and 07 require a qualified model.

X-ASR alone fit the 500 MB download limit (500,000,000 bytes for the
published archive). In the supplemental Linux test it processed 127.316 s
of audio in 9.856 s once loaded (8.96× faster than small at 88.337 s).
X-ASR found 3 of 16 navigation anchors and small found 8.
X-ASR missed Python, API and JSON in the short mixed clip. No candidate established
the required combination of Apache-2.0/MIT code and weights, download size,
peak RSS ≤ 1.5 GiB (1,536 MiB), clear speedup over small, CPU RTF ≤ 0.35,
usable punctuation and technical terms, accurate anchors and no text on
five seconds of silence. The requested Edge TTS corpus remains unverified.

## Decision by model

- **X-ASR** preserved CPU and 三十二 and supplied commas and full stops.
  It rendered 遍历 as 便利 and Python as “I 等”. The API sentence
  included “B I R 回 js”. On the long fixture JSON survived once in four
  repetitions. Several spans started with 据 instead of 数据. Low error
  on three hits hides the thirteen missed anchors.
- **FireRed** exceeded the download limit. Both short outputs lacked
  punctuation. CPU became CBU and neither mixed anchor survived.
- **Cohere** exceeded the download limit. Every speech decode failed
  (24/24 spans including repeats). The process exited zero with empty strings.
  stderr reported dimension 4 of `in_n_layer_self_k_cache` was 0 instead
  of 128. [Nano support and cache sizing](https://github.com/k2-fsa/sherpa-onnx/commit/6c0b71b67a56dfde0ceb08e41789e66419818583)
  landed December 12, after the [December 9 stable wheel](https://pypi.org/project/sherpa-onnx/2.0.4/).
  Punctuation, terminology and navigation could not be scored. Fast errors
  cannot support a throughput claim.
- **Qwen** exceeded both download and memory ceilings. Mandarin retained
  二叉树的遍历 and the question mark. Mixed speech kept CPU and 三十二
  but rendered Python as 派生, API as P.I. and 二百 as 二八. Python
  survived twice in four repetitions on the long fixture.
- **small** produced commas and full stops on Mandarin and retained CPU
  and 三十二 on mixed speech. It also missed Python, API and JSON. This
  shared failure makes it especially unsafe to generalize from this voice.
  The short repeats reproduced the first-pass segments for all working paths.

## Experiment

**Fixture deviation.** The requested `edge-tts` 7.4.2 attempt with
`zh-CN-XiaoxiaoNeural` stopped at proxy CONNECT 403 for
`speech.platform.bing.com`. No Edge speech was returned. The measurements
below are **supplemental**, using locally synthesized eSpeak NG speech.
They can uncover failures but cannot qualify a default on the specified
Edge corpus. No live Bilibili requests, host Cookies or private recordings
were used.

Linux 6.18.64 x86-64, KVM, Intel Xeon Platinum 8573C, five visible
single-thread vCPUs, cgroup quota 400,000 µs per 100,000 µs (four CPU
equivalents), 32 GiB memory limit. CPython 3.12.14 in a disposable
environment outside the checkout. One CPU recognizer at a time,
four recognizer threads, `OMP_NUM_THREADS=4`, `MKL_NUM_THREADS=1`,
`OPENBLAS_NUM_THREADS=1`. No concurrent build, test suite or archive
extraction during scored trials. No cache flush or CPU affinity pinning.

### Inputs and scoring

eSpeak NG via espeakng-loader 0.2.4, 155 words/min, `cmn` voice,
switching to `en-us` for each Latin token, spelling CPU and API as
separate letters. The four source lines in order were

1. 今天我们学习二叉树的遍历，先访问根节点，再看左边和右边。
2. 数据结构决定了查询速度。请比较两种方法，哪一种更快？
3. Python 三点一二可以使用 CPU，同时处理三十二个任务。
4. API 返回 JSON 格式的数据，状态码是二百。

Resample 22,050 Hz synthesis to signed mono 16 kHz, trim each clip to
20 ms around the first and last samples with magnitude above 250, prepend
1 s silence and insert 1.2 s gaps. Encode AAC in M4A at 48 kb/s with
FFmpeg 7.1.5. Mandarin (Z) uses 1, 2. Mixed (M) uses 3, 4. Long (L)
repeats 1, 3, 2, 4 four times. Silence (S) is 80,000 zero input samples.
All engines read the same four files. An exploratory single-voice X-ASR
smoke run during unpacking is excluded from comparisons.

| Input | Seconds | Inserted starts (s) | M4A SHA-256 |
| --- | ---: | --- | --- |
| Z | 17.7733125 | 1, 9.96725 | `fe8b778f928ee5da4b7e147c42d686f5d4f42a6a76683b9f2121abe16b48770a` |
| M | 13.70575 | 1, 8.5164375 | `6308e196f7196217d83a4b37bed5130949a7dc65062b07c3c6cbf5a800addf69` |
| L | 127.31625 | 1, 9.96725, 17.4836875, 26.48975, each plus 0, 1, 2 or 3 × 31.8790625 | `d30f50294a68ce7175617462e17fbb57db26ab0044a04dd11deaad6cac5ae644` |
| S | 5 | none | `29e92482f6dcd1d0a09c36d68742eb7b8ac0ce5fbce1569b428106d0e9d1fb02` |

Follow the [prior navigation test](../wave-3-local-asr/01-qualification.md).
For each clip use the nearest segment start containing 今天, 数据/數據,
Python (also pyython) or API respectively, case-insensitive, ignoring
whitespace, strictly under 7 s absolute error. Report hits and mean/max
absolute error **on hits only**. These are inserted clip starts, without
word-level alignment. Repetition probes drift. Synthetic pronunciation and
VAD clipping can both influence results. This is a small vocabulary check,
with no human word-accuracy estimate.

### Trial boundaries

Run X-ASR, FireRed, Cohere, Qwen and small in sequence. For each, launch
a fresh process for S, Z, M and L in that order. Each Z and M process
repeats its input once on the same recognizer (`model_reused=true` on the
repeat, by construction). Each process has a 180 s watchdog, then a 2 s
kill grace period. Single observations per condition, no medians or
claims of statistical significance.

- PyAV seeks backward to the start of the first audio stream, decodes,
  resamples to mono signed 16 kHz, flushes, trims AAC padding to the original
  sample count and scales by 1/32768 to float32. Seek/decode includes file
  open and close. This exercises a zero-offset seek only.
- sherpa-onnx uses one Silero v4 detector thread, 512-sample windows,
  threshold 0.5, 500 ms minimum silence, 250 ms minimum speech and
  20 s maximum speech. Reset per input, zero-pad the last window, flush
  and offset each result by the detected span start. Use the offline
  transducer, FireRed CTC, Cohere (`zh`, punctuation and ITN) and
  Qwen3 recognizers with default greedy settings and no hints.
- small uses CPU INT8, language detection, beam 5, no previous text
  conditioning and bundled Silero v6, matching the [worker](../../../src/asr/whisper.ts).
  Count the speech precheck and internal VAD and chunk collection as VAD.
  Each path short-circuits on empty speech. This checks silence behavior
  of the gated pipeline only.
- Load is model construction after imports, including eager detector setup
  where applicable. Lazy initialization falls in the first call. Inference
  includes feature extraction and recognition through materializing the last
  segment, excluding audio I/O and VAD. Wall is seek/decode + VAD + inference.
  CPU RTF = first-call wall / input seconds. Speedup = small first-call wall
  / candidate first-call wall for that input. Process time includes imports,
  load, both calls when present, serialization and exit. Peak RSS uses Linux
  wait4 high-water KiB divided by 1,024. No download or installation time
  enters the measurements.

The comparison includes each pipeline’s own speech detection and time
mapping. The sherpa paths use VAD starts. Whisper restores segment times
after VAD. Both choices affect speed and navigation independently of the
underlying recognizer.

## Same-container measurements

All times in seconds, RSS in MiB. Z and M process totals include the warm
repeat. Error rows show elapsed time to failure. A speedup requires two
successful speech runs. Silence bypassed recognition and has no speed score.

| Engine | Input | Load | Seek/decode | VAD | Inference | Wall | RTF | Speedup | Process | Peak RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small | Z | 1.427 | 0.015 | 0.090 | 9.882 | 9.987 | 0.562 | 1.00× | 20.924 | 884.0 |
| small | M | 2.334 | 0.011 | 0.075 | 10.118 | 10.203 | 0.744 | 1.00× | 22.299 | 885.0 |
| small | L | 2.639 | 0.090 | 0.473 | 87.773 | 88.337 | 0.694 | 1.00× | 91.478 | 1215.4 |
| small | S | 1.897 | 0.007 | 0.052 | — | 0.059 | — | — | 2.481 | 571.4 |
| X-ASR | Z | 2.977 | 0.015 | 0.138 | 1.241 | 1.394 | 0.078 | 7.16× | 6.600 | 440.1 |
| X-ASR | M | 2.183 | 0.031 | 0.123 | 1.359 | 1.513 | 0.110 | 6.74× | 5.576 | 430.8 |
| X-ASR | L | 2.113 | 0.544 | 0.965 | 8.347 | 9.856 | 0.077 | 8.96× | 12.263 | 453.0 |
| X-ASR | S | 2.802 | 0.026 | 0.049 | — | 0.075 | — | — | 3.193 | 329.3 |
| FireRed | Z | 2.933 | 0.015 | 0.126 | 5.504 | 5.645 | 0.318 | 1.77× | 14.130 | 1013.0 |
| FireRed | M | 3.910 | 0.013 | 0.086 | 3.918 | 4.017 | 0.293 | 2.54× | 12.202 | 996.6 |
| FireRed | L | 3.029 | 0.108 | 0.775 | 39.184 | 40.067 | 0.315 | 2.20× | 43.379 | 1040.5 |
| FireRed | S | 5.974 | 0.013 | 0.024 | — | 0.038 | — | — | 6.263 | 980.1 |
| Cohere | Z | 6.151 | 0.017 | 0.111 | 0.589 error | 0.717 | — | — | 7.905 | 1207.5 |
| Cohere | M | 3.947 | 0.014 | 0.076 | 0.444 error | 0.534 | — | — | 5.259 | 1198.0 |
| Cohere | L | 3.398 | 0.114 | 0.754 | 3.940 error | 4.807 | — | — | 8.474 | 1227.5 |
| Cohere | S | 6.469 | 0.013 | 0.024 | — | 0.037 | — | — | 6.818 | 1119.9 |
| Qwen | Z | 7.098 | 0.016 | 0.104 | 7.516 | 7.636 | 0.430 | 1.31× | 21.991 | 1701.9 |
| Qwen | M | 6.707 | 0.013 | 0.080 | 6.246 | 6.339 | 0.463 | 1.61× | 20.226 | 1720.1 |
| Qwen | L | 5.808 | 0.142 | 0.782 | 55.065 | 55.989 | 0.440 | 1.58× | 62.268 | 1839.4 |
| Qwen | S | 7.316 | 0.009 | 0.024 | — | 0.033 | — | — | 7.676 | 1344.5 |

### Warm repeats

The second pass reopens the file and runs VAD again on the same loaded model.

| Engine | Input | Seek/decode | VAD | Inference | Wall | RTF | Speedup vs warm small |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| small | Z | 0.023 | 0.067 | 8.905 | 8.995 | 0.506 | 1.00× |
| small | M | 0.015 | 0.049 | 9.237 | 9.301 | 0.679 | 1.00× |
| X-ASR | Z | 0.063 | 0.179 | 1.720 | 1.963 | 0.110 | 4.58× |
| X-ASR | M | 0.046 | 0.291 | 1.224 | 1.561 | 0.114 | 5.96× |
| FireRed | Z | 0.020 | 0.142 | 5.147 | 5.309 | 0.299 | 1.69× |
| FireRed | M | 0.012 | 0.103 | 3.879 | 3.994 | 0.291 | 2.33× |
| Cohere | Z | 0.016 | 0.104 | 0.641 error | 0.762 | — | — |
| Cohere | M | 0.015 | 0.080 | 0.425 error | 0.520 | — | — |
| Qwen | Z | 0.020 | 0.107 | 6.702 | 6.829 | 0.384 | 1.32× |
| Qwen | M | 0.014 | 0.078 | 6.699 | 6.791 | 0.495 | 1.37× |

### Navigation and silence

First-call anchor hits followed by mean/max absolute error in seconds.
Missing anchors are excluded from errors. A dash means no valid recognition.

| Engine | Z | M | L | S output segments |
| --- | --- | --- | --- | ---: |
| small | 2/2 0.594/0.877 | 0/2 | 8/16 1.043/1.541 | 0 |
| X-ASR | 2/2 0.074/0.087 | 0/2 | 3/16 0.064/0.076 | 0 |
| FireRed | 2/2 0.074/0.087 | 0/2 | 3/16 0.064/0.076 | 0 |
| Cohere | — | — | — | 0 |
| Qwen | 2/2 0.074/0.087 | 0/2 | 6/16 0.103/0.368 | 0 |

## License evidence

- [sherpa-onnx v2.0.4](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/LICENSE) is Apache-2.0. The downloaded VAD reports a 16 kHz k2-fsa export of [Silero v4](https://github.com/snakers4/silero-vad/blob/915dd3d639b8333a52e001af095f87c5b7f1e0ac/LICENSE) (MIT). The reference uses [faster-whisper 1.2.1](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/LICENSE) (MIT) and its bundled [Silero v6](https://github.com/snakers4/silero-vad/blob/fba061dc5559f696e62171e9a0741782b0fdc23c/LICENSE) (MIT), `assets/silero_vad_v6.onnx` SHA-256 `4cbf549b8326f60f80f2536d9eefeb450a9abe83365a098031c89719f1be17d2`. See the [earlier review](../wave-3-local-asr/01-qualification.md) for Whisper, CTranslate2, ONNX Runtime and decoder terms. No binaries are redistributed here.
- **X-ASR** has the strongest trace. The archive README identifies the [project](https://github.com/Gilgamesh-J/X-ASR/tree/838297cd47fed858e6cf72eaf5a52f948a3edd73). Its [Apache-2.0 license](https://github.com/Gilgamesh-J/X-ASR/blob/838297cd47fed858e6cf72eaf5a52f948a3edd73/LICENSE) and project-wide README statement support applying Apache-2.0 to the code and [published punctuation checkpoint](https://github.com/Gilgamesh-J/X-ASR/blob/838297cd47fed858e6cf72eaf5a52f948a3edd73/X-ASR-zh-en/zipformer/checkpoint/fintuned_with_punctuation.pt). Checkpoint coverage is inferred from its inclusion in the project, with no separate weight grant verified. The [exporter](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/scripts/zipformer-transducer/x-asr/export-non-streaming.sh) uses that path. The [INT8 release](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/.github/workflows/export-x-asr.yaml#L79-L91) includes an FP32 decoder with quantized encoder and joiner. The archive hash pins the converted files. The upstream checkout used for conversion was not independently reconstructed.
- **FireRed** links to [FireRedASR2-AED](https://www.modelscope.cn/models/FireRedTeam/FireRedASR2-AED) in its README. Only the encoder and CTC branch were exported. [FireRedASR2S code](https://github.com/FireRedTeam/FireRedASR2S/blob/4e7d9aaf4482a47cec1724807026b9b151926eb5/LICENSE) is Apache-2.0.
- **Cohere** links to [CohereLabs/cohere-transcribe-2.0-nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano). The [Transformers implementation](https://github.com/huggingface/transformers/blob/f49b28caecaa62d8ada68f639d06aad8b2aea7b6/src/transformers/models/cohere_asr_v2/modeling_cohere_asr_v2.py) carries Apache-2.0 terms.
- **Qwen** links to [the converted weights](https://modelscope.cn/models/zengshuishui/Qwen3-ASR-onnx/files). Both [Qwen3-ASR code](https://github.com/QwenLM/Qwen3-ASR/blob/7c6daf77a2421100f5fb066495372c00129d39ff/LICENSE) and the [export project](https://github.com/Wasser1462/Qwen3-ASR-onnx/blob/96dad6b300a8a8fdb2097c899899562a8ad2f35c/LICENSE) use Apache-2.0. The [0.6B model card](https://huggingface.co/Qwen/Qwen3-ASR-0.6B) is a separate checkpoint reference.

The proxy denied access to the FireRed, Cohere and Qwen weight hosts.
Their archive READMEs give provenance but no independent license grant for
the weights. Leave those three weight checks **unverified** despite the
earlier specification's license summary. No claim of incompatible terms.

## Pinned downloads

The [asr-models release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models)
is mutable. These are the specific downloads, [release asset IDs and digests](https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/asr-models)
checked on 2026-12-26. Each local length and SHA-256 matched before extraction.
Only model files and metadata were needed. No included recordings or Python
examples were run.

| Candidate or VAD | Download | Asset ID | Bytes | SHA-256 |
| --- | --- | ---: | ---: | --- |
| FireRedASR2-CTC | [sherpa-onnx-fire-red-asr2-ctc-zh_en-int8-2026-02-25.tar.bz2](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-fire-red-asr2-ctc-zh_en-int8-2026-02-25.tar.bz2) | 362637452 | 520,516,278 | `1da8b737ecc5e29f36759a4460c754863e7c919a4ba325aea187331fbfc83274` |
| Cohere Transcribe 2.0 Nano | [sherpa-onnx-cohere-transcribe-2.0-nano-int8.tar.bz2](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-cohere-transcribe-2.0-nano-int8.tar.bz2) | 868240637 | 515,904,224 | `9ebcb7a6e2717f685111d515e39e872bc54e9c2bd45c2b16a52e8b619b9cafb3` |
| X-ASR Zipformer zh-en punct | [sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03.tar.bz2](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03.tar.bz2) | 460927314 | 136,396,739 | `5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224` |
| Qwen3-ASR-0.6B | [sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2) | 390698077 | 878,702,423 | `393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96` |
| Silero v4 | [silero_vad.onnx](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx) | 271935959 | 643,854 | `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6` |

Linux x86-64 wheels from the pip install report. Both sherpa hashes also
matched the [binding](https://pypi.org/pypi/sherpa-onnx/2.0.4/json) and
[core](https://pypi.org/pypi/sherpa-onnx-core/2.0.4/json) PyPI release manifests.

| Package | Wheel | SHA-256 |
| --- | --- | --- |
| sherpa-onnx | [sherpa_onnx-2.0.4-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl](https://files.pythonhosted.org/packages/43/73/eb35466015d61ef29a1e6f5c10fdc7ebf151108101e58e9082a5243d8f2c/sherpa_onnx-2.0.4-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl) | `7b36dccf08068325026bd5424213c531620a2439b0e3486d8846e21a024d7210` |
| faster-whisper | [faster_whisper-1.2.1-py3-none-any.whl](https://files.pythonhosted.org/packages/05/99/49ee85903dee060d9f08297b4a342e5e0bcfca2f027a07b4ee0a38ab13f9/faster_whisper-1.2.1-py3-none-any.whl) | `79a66ad50688c0b794dd501dc340a736992a6342f7f95e5811be60b5224a26a7` |
| av | [av-18.1.0-cp311-abi3-manylinux_2_28_x86_64.whl](https://files.pythonhosted.org/packages/27/3a/204dbfc3e08eb4cdc6e6ff57be02150bc44523ebdb50182d10025792ebd9/av-18.1.0-cp311-abi3-manylinux_2_28_x86_64.whl) | `8a032e8d8ebc73dec079364b9b4a6837638a2d106e8472314e685ffbf163e700` |
| ctranslate2 | [ctranslate2-4.8.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl](https://files.pythonhosted.org/packages/ea/34/a0ac6e2538b7d730e4537cd01ded7817dda9bc97f5b6161bbd52d16e70a3/ctranslate2-4.8.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl) | `247efccc2da9a63e8bf22abb4e87789f44ec1454bdcb227b07860cdc826fc89a` |
| onnxruntime | [onnxruntime-1.29.0-cp312-cp312-manylinux_2_28_x86_64.whl](https://files.pythonhosted.org/packages/96/eb/e6968f5e41aac3125f2ff5708855f09cb0b70d85ed3115b625b0b58305ba/onnxruntime-1.29.0-cp312-cp312-manylinux_2_28_x86_64.whl) | `2b80d8c7ec2cc7438e4da3760b88c24568cba72c9ace96d668800a6c79419acb` |
| sherpa-onnx-core | [sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl](https://files.pythonhosted.org/packages/eb/49/72fc824414b42d3f0729f9b6ed7f43c1c506b085b0f927f6217ebcbe6c02/sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl) | `085a997fd0d12f1b0dcc98c72dfeed8127be31d88399fb28122c524cb4585698` |
| edge-tts | [edge_tts-7.4.2-py3-none-any.whl](https://files.pythonhosted.org/packages/99/9c/bb606289e957c132413eaa14e4b35f8a1525c57b9a690abe6c4d871c09c7/edge_tts-7.4.2-py3-none-any.whl) | `af0a696013273e8637d44fa3fc7b261d6a3f00f1a28de6994e053a34037b2953` |
| numpy | [numpy-2.5.5-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl](https://files.pythonhosted.org/packages/99/61/522b973ba38987b22a4a71beaed2ea6ac9fd4f687baaa2bc9a45100625e0/numpy-2.5.5-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl) | `704d819265e5d1064d932968e9ee85fff2103ccc78c05b878c06943ba27b8507` |
| espeakng-loader | [espeakng_loader-0.2.4-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl](https://files.pythonhosted.org/packages/de/1e/25ec5ab07528c0fbb215a61800a38eca05c8a99445515a02d7fa5debcb32/espeakng_loader-0.2.4-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl) | `08721baf27d13d461f6be6eed9a65277e70d68234ff484fd8b9897b222cdcb6d` |

The [Systran small snapshot](https://huggingface.co/Systran/faster-whisper-small/tree/536b0662742c02347bc0e980a01041f333bce120)
was unavailable from Hugging Face and the ModelScope mirror (proxy CONNECT
403). Used a [GitHub mirror](https://github.com/kytu282-sys/faster-whisper-small/releases/tag/v1)
only for transport. Verified every file independently against the pre-existing
[repository manifest](../../../src/asr/model-manifest.ts) before loading
the local directory. Total 486,212,372 bytes.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| [config.json](https://github.com/kytu282-sys/faster-whisper-small/releases/download/v1/config.json) | 2,370 | `b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828` |
| [model.bin](https://github.com/kytu282-sys/faster-whisper-small/releases/download/v1/model.bin) | 483,546,902 | `3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671` |
| [tokenizer.json](https://github.com/kytu282-sys/faster-whisper-small/releases/download/v1/tokenizer.json) | 2,203,239 | `fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab` |
| [vocabulary.txt](https://github.com/kytu282-sys/faster-whisper-small/releases/download/v1/vocabulary.txt) | 459,861 | `34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913` |

## Unverified Boundary

These Linux cloud vCPU measurements cannot set a laptop budget. Reopen
qualification with the requested Edge fixtures, explicit weight terms
and compatible pinned wheels before adopting any model. Repeat controlled
comparisons with fresh processes and broader speech before relying on
speed or accuracy. A future single winner still needs a local Windows
x64 CPU spot-check against small, including cold and warm paths, peak RSS,
mixed terms, anchors and silence, before raising conservative caps.
Windows wheels, portable CPython and CUDA were not exercised here.
