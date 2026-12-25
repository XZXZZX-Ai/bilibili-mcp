import { spawn, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import {
  MAX_PTS_JITTER_SAMPLES,
  recognitionWindow,
  SEEK_PREROLL_SECONDS,
  WHISPER_SAMPLE_RATE,
  WHISPER_SCRIPT,
  type RecognitionRange,
} from "../src/asr/whisper.js";
import { parseAsrNdjson, runManagedAsrRuntime } from "../src/asr/transcription.js";

const python = process.platform === "win32" ? "python" : "python3";
const available = spawnSync(python, ["-IBS", "-c", "import array, fractions"], {
  env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR },
  timeout: 5000,
  windowsHide: true,
});

interface FakeStreamOptions {
  totalSeconds?: number;
  frameSeconds?: number;
  streamTimeBase?: number;
  seekMode?: "ok" | "error" | "past_first" | "no_seek_method";
  seekKeyframeOffsetSeconds?: number;
  jitterSamples?: number[];
  initialPtsSamples?: number;
  flushSamples?: number;
  flushMissingPts?: boolean;
  nonFlushMissingPtsAt?: number;
  detectedLanguage?: string | null;
  emptyStream?: boolean;
  assertSeekCalled?: boolean;
  assertMaxDecodedFrames?: number;
  vadSpansSamples?: Array<[number, number]>;
  assertExpectedPrompt?: string | null;
}

function buildFakePackages(opts: FakeStreamOptions = {}): string {
  const cfg = JSON.stringify({
    totalSeconds: opts.totalSeconds ?? 47,
    frameSeconds: opts.frameSeconds ?? 1,
    streamTimeBase: opts.streamTimeBase ?? 48000,
    seekMode: opts.seekMode ?? "ok",
    seekKeyframeOffsetSeconds: opts.seekKeyframeOffsetSeconds ?? -0.5,
    jitterSamples: opts.jitterSamples ?? [],
    initialPtsSamples: opts.initialPtsSamples ?? 0,
    flushSamples: opts.flushSamples ?? 0,
    flushMissingPts: opts.flushMissingPts ?? false,
    nonFlushMissingPtsAt: opts.nonFlushMissingPtsAt ?? -1,
    detectedLanguage: opts.detectedLanguage === undefined ? "zh" : opts.detectedLanguage,
    emptyStream: opts.emptyStream ?? false,
    assertSeekCalled: opts.assertSeekCalled ?? false,
    assertMaxDecodedFrames: opts.assertMaxDecodedFrames ?? null,
    vadSpansSamples: opts.vadSpansSamples === undefined ? null : opts.vadSpansSamples,
    assertExpectedPrompt: opts.assertExpectedPrompt === undefined ? "__unset__" : opts.assertExpectedPrompt,
  });

  return `
import json as _json, sys
from array import array
from fractions import Fraction
from types import SimpleNamespace

_cfg = _json.loads(${JSON.stringify(cfg)})
_state = {"seeks": [], "decoded_frames": 0, "opens": 0}

class _Frame:
    def __init__(self, samples, pts, time_base, marker=0.0):
        self._samples = samples
        self.pts = pts
        self.time_base = time_base
        self._marker = marker
    def to_ndarray(self): return self
    def ravel(self): return self
    def astype(self, dtype): return self
    def __truediv__(self, divisor):
        return array("f", [self._marker]) * self._samples

class _Source:
    def __init__(self):
        self._start_sample = _cfg["initialPtsSamples"]
        self._did_seek = False
        if _cfg["seekMode"] != "no_seek_method":
            self.streams = SimpleNamespace(audio=[SimpleNamespace(time_base=Fraction(1, _cfg["streamTimeBase"]))])
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def seek(self, offset, backward=False, stream=None):
        if _cfg["seekMode"] == "no_seek_method":
            raise AttributeError("no seek")
        assert backward is True
        _state["seeks"].append((offset, backward, stream is not None))
        if _cfg["seekMode"] == "error":
            raise RuntimeError("seek failed")
        tb = float(stream.time_base) if stream is not None else 1.0 / 1_000_000
        target_sec = offset * tb
        self._did_seek = True
        if _cfg["seekMode"] == "past_first":
            self._start_sample = int((target_sec + ${SEEK_PREROLL_SECONDS} + 1.5) * ${WHISPER_SAMPLE_RATE})
        else:
            landed = max(0.0, target_sec + _cfg["seekKeyframeOffsetSeconds"])
            self._start_sample = int(round(landed * ${WHISPER_SAMPLE_RATE}))
    def decode(self, audio):
        assert audio == 0
        if _cfg["emptyStream"]:
            return
        total = int(round(_cfg["totalSeconds"] * ${WHISPER_SAMPLE_RATE}))
        step = int(round(_cfg["frameSeconds"] * ${WHISPER_SAMPLE_RATE}))
        pos = self._start_sample
        idx = 0
        while pos < total:
            size = min(step, total - pos)
            _state["decoded_frames"] += 1
            yield (pos, size, idx)
            pos += size
            idx += 1

class _NoSeekSource:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def decode(self, audio):
        assert audio == 0
        if _cfg["emptyStream"]:
            return
        total = int(round(_cfg["totalSeconds"] * ${WHISPER_SAMPLE_RATE}))
        step = int(round(_cfg["frameSeconds"] * ${WHISPER_SAMPLE_RATE}))
        pos = _cfg["initialPtsSamples"]
        idx = 0
        while pos < total:
            size = min(step, total - pos)
            _state["decoded_frames"] += 1
            yield (pos, size, idx)
            pos += size
            idx += 1

def _open_dispatch(file, format, options):
    assert format == "mov" and options["protocol_whitelist"] == "file"
    _state["opens"] += 1
    if _cfg["seekMode"] == "no_seek_method":
        return _NoSeekSource()
    return _Source()

class _Resampler:
    def __init__(self, **options):
        assert options["rate"] == ${WHISPER_SAMPLE_RATE}
        self._last_end = None
    def resample(self, frame):
        if frame is None:
            if _cfg["flushSamples"] > 0:
                if _cfg["flushMissingPts"]:
                    return [_Frame(_cfg["flushSamples"], None, None, 0.25)]
                return [_Frame(_cfg["flushSamples"], self._last_end, Fraction(1, ${WHISPER_SAMPLE_RATE}), 0.25)]
            return []
        pos, size, idx = frame
        self._last_end = pos + size
        if idx == _cfg["nonFlushMissingPtsAt"]:
            return [_Frame(size, None, None)]
        jitters = _cfg["jitterSamples"]
        jitter = jitters[idx % len(jitters)] if jitters and idx > 0 else 0
        return [_Frame(size, pos + jitter, Fraction(1, ${WHISPER_SAMPLE_RATE}), float(pos) / ${WHISPER_SAMPLE_RATE})]

class _FakeAudioBuffer:
    def __init__(self, arr):
        self._arr = arr
    def __len__(self): return len(self._arr)
    def __getitem__(self, item): return self._arr[item]

sys.modules["av"] = SimpleNamespace(open=_open_dispatch, AudioResampler=_Resampler, time_base=1_000_000)
sys.modules["numpy"] = SimpleNamespace(
    float32="float32",
    frombuffer=lambda buf, dtype: _FakeAudioBuffer(buf.cast("f")),
)

class _WhisperModel:
    def __init__(self, root, **kw):
        assert kw["local_files_only"] is True
        assert kw["cpu_threads"] == 4
    def transcribe(self, data, **kw):
        assert kw["language"] is None
        assert kw["beam_size"] == 5
        assert kw["vad_filter"] is True
        assert kw["vad_parameters"] == {"min_silence_duration_ms": 500}
        assert kw["condition_on_previous_text"] is False
        assert kw["compression_ratio_threshold"] == 2.4
        assert kw["log_prob_threshold"] == -1.0
        assert kw["no_speech_threshold"] == 0.6
        if _cfg["assertExpectedPrompt"] != "__unset__":
            assert kw.get("initial_prompt") == _cfg["assertExpectedPrompt"], f"prompt mismatch: {kw.get('initial_prompt')}"
        if _cfg["vadSpansSamples"] is not None and len(_cfg["vadSpansSamples"]) == 0:
            raise AssertionError("transcribe must not be called when VAD found zero speech")
        if _cfg["assertSeekCalled"]:
            assert len(_state["seeks"]) >= 1, f"expected seek to be called: {_state}"
        if _cfg["assertMaxDecodedFrames"] is not None:
            assert _state["decoded_frames"] <= _cfg["assertMaxDecodedFrames"], (
                f"decoded {_state['decoded_frames']} frames > {_cfg['assertMaxDecodedFrames']}"
            )
        n = len(data) / ${WHISPER_SAMPLE_RATE}
        segs = [
            SimpleNamespace(text="API。", start=0.25, end=min(n, 2.5)),
            SimpleNamespace(text="  数据  ", start=min(n, 3.0), end=n),
        ]
        return segs, SimpleNamespace(language=_cfg["detectedLanguage"])

sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=_WhisperModel)
if _cfg["vadSpansSamples"] is not None:
    class _VadOptions:
        def __init__(self, min_silence_duration_ms=500):
            assert min_silence_duration_ms == 500
    sys.modules["faster_whisper.vad"] = SimpleNamespace(
        VadOptions=_VadOptions,
        get_speech_timestamps=lambda audio, vad_options=None, min_silence_duration_ms=None: [
            {"start": s, "end": e} for s, e in _cfg["vadSpansSamples"]
        ],
    )
`;
}

function runFixture(
  opts: FakeStreamOptions,
  {
    range,
    durationSeconds,
    maxAudioSeconds,
    maxActiveSpeechSeconds,
    biasingPrompt,
    progress = [],
    progressEnds = [],
    progressTotals = new Set<number | undefined>(),
  }: {
    range?: RecognitionRange;
    durationSeconds?: number;
    maxAudioSeconds?: number;
    maxActiveSpeechSeconds?: number;
    biasingPrompt?: string;
    progress?: string[];
    progressEnds?: number[];
    progressTotals?: Set<number | undefined>;
  } = {},
) {
  const script = buildFakePackages(opts);
  return runManagedAsrRuntime(python, "fixture", "fixture.m4a", {
    executionProfile: { device: "cpu", computeType: "int8" },
    durationSeconds: durationSeconds ?? opts.totalSeconds ?? 47,
    range,
    maxAudioSeconds,
    maxActiveSpeechSeconds,
    biasingPrompt,
    onProgress: (event) => {
      progress.push(event.stage);
      if (event.stage === "transcribing") {
        progressTotals.add(event.durationSeconds);
        progressEnds.push(event.endSeconds);
      }
    },
    spawnFn(exe, args, options) {
      const input = [...args];
      input[0] = "-IBS";
      input[2] = script + input[2];
      return spawn(exe, input, options);
    },
  });
}

it("removes legacy 24-second mandarin split from the Whisper script and enforces unified Silero VAD + repetition guards", () => {
  expect(WHISPER_SCRIPT).not.toContain("np.empty(24 * rate");
  expect(WHISPER_SCRIPT).not.toContain('language="zh"');
  expect(WHISPER_SCRIPT).toContain("vad_filter=True");
  expect(WHISPER_SCRIPT).toContain('"min_silence_duration_ms": 500');
  expect(WHISPER_SCRIPT).toContain("language=None");
  expect(WHISPER_SCRIPT).toContain("condition_on_previous_text=False");
  expect(WHISPER_SCRIPT).toContain("backward=True");
});

it.skipIf(available.status !== 0)("transcribes a full Part with unified Silero VAD, auto-language detection, and repetition guards", async () => {
  const progress: string[] = [];
  const result = await runFixture({ totalSeconds: 47, detectedLanguage: "en" }, { progress });
  expect(result.language).toBe("en");
  expect(result.processedSeconds).toBe(47);
  expect(result.segments).toEqual([
    { from: 0.25, to: 2.5, content: "API。" },
    { from: 3, to: 47, content: "数据" },
  ]);
  expect(progress).toContain("transcribing");
});

it.skipIf(available.status !== 0)("seeks directly to keyframe with bounded pre-roll on a 2-hour file without linear prefix decoding", async () => {
  const progressEnds: number[] = [];
  const progressTotals = new Set<number | undefined>();
  const result = await runFixture(
    {
      totalSeconds: 7200,
      frameSeconds: 1,
      seekMode: "ok",
      seekKeyframeOffsetSeconds: -0.5,
      detectedLanguage: "zh",
      assertSeekCalled: true,
      assertMaxDecodedFrames: 320,
    },
    {
      durationSeconds: 7200,
      range: { start_seconds: 3600, end_seconds: 3900 },
      progressEnds,
      progressTotals,
    },
  );
  expect(result.language).toBe("zh");
  expect(result.processedSeconds).toBe(310);
  expect(result.segments).toHaveLength(2);
  expect(result.segments[0]).toEqual({ from: 3595.25, to: 3597.5, content: "API。" });
  expect(result.segments[1]).toEqual({ from: 3598, to: 3905, content: "数据" });
  expect([...progressTotals]).toEqual([310]);
  expect(progressEnds[0]).toBe(0);
  expect(progressEnds.at(-1)).toBe(310);
});

it.skipIf(available.status !== 0).each(["error", "past_first", "no_seek_method"] as const)(
  "falls back safely to sequential start-of-stream decoding when seek fails or overshoots (%s)",
  async (seekMode) => {
    const result = await runFixture(
      { totalSeconds: 120, frameSeconds: 2, seekMode, detectedLanguage: "zh" },
      { durationSeconds: 120, range: { start_seconds: 36, end_seconds: 44 } },
    );
    expect(result.processedSeconds).toBe(18);
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0].from).toBe(31.25);
    expect(result.segments[1].to).toBe(49);
  },
);

it.skipIf(available.status !== 0)("tolerates ordinary ~50 ms AAC PTS jitter while still aborting on severe timeline discontinuities", async () => {
  const ok = await runFixture(
    { totalSeconds: 20, frameSeconds: 1, jitterSamples: [480, -320, 720, -480, 0] },
    { durationSeconds: 20 },
  );
  expect(ok.processedSeconds).toBe(20);
  expect(ok.segments).toHaveLength(2);

  const boundary = await runFixture(
    { totalSeconds: 10, frameSeconds: 1, jitterSamples: [MAX_PTS_JITTER_SAMPLES] },
    { durationSeconds: 10 },
  );
  expect(boundary.processedSeconds).toBe(10);

  await expect(
    runFixture({ totalSeconds: 10, frameSeconds: 1, jitterSamples: [MAX_PTS_JITTER_SAMPLES + 1] }, { durationSeconds: 10 }),
  ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });

  await expect(
    runFixture(
      { totalSeconds: 60, frameSeconds: 1, jitterSamples: [1200] },
      { durationSeconds: 60, range: { start_seconds: 20, end_seconds: 30 } },
    ),
  ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});

it.skipIf(available.status !== 0)("handles negative priming PTS and small positive initial AAC offset safely", async () => {
  const negative = await runFixture(
    { totalSeconds: 10, frameSeconds: 1, initialPtsSamples: -1024 },
    { durationSeconds: 10 },
  );
  expect(negative.processedSeconds).toBe(10);

  const smallPositive = await runFixture(
    { totalSeconds: 10, frameSeconds: 1, initialPtsSamples: 320, jitterSamples: [600] },
    { durationSeconds: 10 },
  );
  expect(smallPositive.processedSeconds).toBe(10 - 320 / WHISPER_SAMPLE_RATE);

  await expect(
    runFixture({ totalSeconds: 10, frameSeconds: 1, initialPtsSamples: 1600 }, { durationSeconds: 10 }),
  ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});

it.skipIf(available.status !== 0)("handles resampler flush frames with missing pts/time_base cleanly without crashing", async () => {
  const full = await runFixture(
    { totalSeconds: 19.5, frameSeconds: 1, flushSamples: 8000, flushMissingPts: true },
    { durationSeconds: 20 },
  );
  expect(full.processedSeconds).toBe(20);
  expect(full.segments).toHaveLength(2);
  expect(full.segments[1].to).toBe(20);

  const ranged = await runFixture(
    { totalSeconds: 46.5, frameSeconds: 1, flushSamples: 16000, flushMissingPts: true },
    { durationSeconds: 47, range: { start_seconds: 36, end_seconds: 44 } },
  );
  expect(ranged.processedSeconds).toBe(16);
  expect(ranged.segments[1].to).toBe(47);

  await expect(
    runFixture({ totalSeconds: 10, frameSeconds: 1, nonFlushMissingPtsAt: 3 }, { durationSeconds: 10 }),
  ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});

it("keeps decimal endpoints exactly at the uncalibrated 120 second budget", () => {
  expect(recognitionWindow({ start_seconds: 5.1, end_seconds: 115.1 }, 200).seconds).toBe(120);
});

it.skipIf(available.status !== 0)("keeps exact decimal cue boundaries after adding the Part offset", async () => {
  const result = await runFixture(
    { totalSeconds: 20, frameSeconds: 1 },
    { durationSeconds: 20, range: { start_seconds: 5.9, end_seconds: 6.2 } },
  );
  expect(result.segments[0].from).toBe(1.15);
  expect(result.segments[1].to).toBe(11.2);
});

it.skipIf(available.status !== 0)("rejects empty, short, or over-budget decoded audio honestly", async () => {
  await expect(runFixture({ emptyStream: true, totalSeconds: 10 }, { durationSeconds: 10 }))
    .rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
  await expect(runFixture({ totalSeconds: 47 }, { durationSeconds: 120 }))
    .rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  await expect(runFixture({ totalSeconds: 47 }, { durationSeconds: 120, range: { start_seconds: 36, end_seconds: 60 } }))
    .rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  await expect(runFixture({ totalSeconds: 121 }, { durationSeconds: 120, maxAudioSeconds: 120 }))
    .rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
  expect((await runFixture({ totalSeconds: 120 }, { durationSeconds: 120, maxAudioSeconds: 120 })).processedSeconds).toBe(120);
});

it.skipIf(available.status !== 0)("skips Whisper hallucination on silent/BGM audio, enforces VAD active speech budget, and passes biasingPrompt in WHISPER_SCRIPT", async () => {
  const silent = await runFixture(
    { totalSeconds: 10, vadSpansSamples: [] },
    { durationSeconds: 10, maxActiveSpeechSeconds: 5 },
  );
  expect(silent.segments).toEqual([]);
  expect(silent.activeSpeechSeconds).toBe(0);
  expect(silent.limitations).toEqual(["empty_speech"]);

  await expect(
    runFixture(
      { totalSeconds: 10, vadSpansSamples: [[0, 8 * WHISPER_SAMPLE_RATE]] },
      { durationSeconds: 10, maxActiveSpeechSeconds: 5 },
    ),
  ).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });

  const biased = await runFixture(
    {
      totalSeconds: 10,
      vadSpansSamples: [[0, 3 * WHISPER_SAMPLE_RATE]],
      assertExpectedPrompt: "PyTorch CUDA",
    },
    { durationSeconds: 10, maxActiveSpeechSeconds: 5, biasingPrompt: "PyTorch CUDA" },
  );
  expect(biased.activeSpeechSeconds).toBe(3);
  expect(biased.limitations).toBeUndefined();
  expect(biased.segments).toHaveLength(2);
});

it("rejects a cue that overlaps the request but escapes the input window, or an impossible sample count", () => {
  const range = recognitionWindow({ start_seconds: 30, end_seconds: 31 }, 60);
  const parse = (start: number, end: number, samples?: number) => parseAsrNdjson([
    { type: "meta", language: "zh" },
    { type: "segment", start, end, text: "API" },
    { type: "done", count: 1, samples },
  ].map((row) => JSON.stringify(row)).join("\n"), range);
  expect(() => parse(0, 31)).toThrow();
  expect(parse(25, 36, 176000).processedSeconds).toBe(11);
  for (const data of [[0, 31, 176000], [30, 37, 176000], [30, 35, 160000.5], [30, 34, 176001], [30, 35, 150000]]) {
    expect(() => parse(data[0], data[1], data[2])).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
  }
});
