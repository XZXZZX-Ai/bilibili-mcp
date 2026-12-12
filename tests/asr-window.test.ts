import { spawn, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { recognitionWindow, type RecognitionRange } from "../src/asr/whisper.js";
import { parseAsrNdjson, runManagedAsrRuntime } from "../src/asr/transcription.js";

const python = process.platform === "win32" ? "python" : "python3";
const available = spawnSync(python, ["-IBS", "-c", "import array"], {
  env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR },
  timeout: 5000, windowsHide: true,
});

const packages = `
import sys
from array import array
from types import SimpleNamespace
class Source:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def decode(self, audio):
        assert audio == 0
        return [11, 18, 18]
def decode(file, format, options):
    assert format == "mov" and options["protocol_whitelist"] == "file"
    return Source()
class Frame:
    def __init__(self, size, pts): self.size, self.pts, self.time_base = size, pts, 1/16000
    def to_ndarray(self): return self
    def ravel(self): return self
    def astype(self, dtype): return self
    def __truediv__(self, divisor): return array("f", [0]) * (self.size * 16000)
class Resampler:
    def __init__(self, **options): assert options["rate"] == 16000
    cursor = 0
    def resample(self, frame):
        if not frame: return []
        out = Frame(frame, self.cursor)
        self.cursor += 16000 * frame
        return [out]
sys.modules["av"] = SimpleNamespace(open=decode, AudioResampler=Resampler)
sys.modules["numpy"] = SimpleNamespace(float32="float32", empty=lambda size,dtype: array("f",[0]) * size)
attempts = 0
def silence(data, min_silence_duration_ms):
    global attempts
    attempts += 1
    assert min_silence_duration_ms == 500
    return [{"end":15*16000},{"start":17*16000}] if attempts == 1 else []
class WhisperModel:
    def __init__(self, root, **kw):
        assert kw["cpu_threads"] == 4 and kw["local_files_only"]
    def transcribe(self, data, **kw):
        assert kw["language"] == "zh" and kw["vad_filter"] and kw["word_timestamps"]
        n = len(data)/16000
        assert n <= 24
        if n == 16:
            words = [SimpleNamespace(word="API。", start=0.25, end=6.73),
                     SimpleNamespace(word="数据", start=8.25, end=16)]
            return [SimpleNamespace(text="API。数据", start=0.25, end=n, words=words)], None
        return [SimpleNamespace(text="API", start=0.25, end=n, words=None)], None
sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=WhisperModel)
sys.modules["faster_whisper.vad"] = SimpleNamespace(get_speech_timestamps=silence)
`;

function fixture(
  script: string, range?: RecognitionRange, progress: string[] = [],
  durationSeconds = range ? 120 : 47, profile: "mandarin" | "classic" = "mandarin", maxAudioSeconds?: number,
) {
  return runManagedAsrRuntime(python, "fixture", "fixture.m4a", {
    executionProfile: { device: "cpu", computeType: "int8" }, profile: profile === "mandarin" ? profile : undefined,
    durationSeconds, range, maxAudioSeconds,
    onProgress: event => progress.push(event.stage),
    spawnFn(exe, args, options) {
      const input = [...args];
      input[0] = "-IBS";
      input[2] = script + input[2];
      return spawn(exe, input, options);
    },
  });
}

it.skipIf(available.status !== 0)("restores Part seconds after a speech gap and a continuous window without losing the tail", async () => {
  const progress: string[] = [];
  const run = (script: string) => fixture(script, undefined, progress);
  const result = await run(packages);
  expect(result.segments).toEqual([
    { from: 0.25, to: 6.73, content: "API。" }, { from: 8.25, to: 16, content: "数据" },
    { from: 16.25, to: 40, content: "API" },
    { from: 40.25, to: 47, content: "API" },
  ]);
  expect(progress).toContain("transcribing");
  const mismatched = await run(packages.replace('word="数据"', 'word="错配"'));
  expect(mismatched.segments[0]).toEqual({ from: 0.25, to: 16, content: "API。数据" });
  await expect(run(packages.replace("[11, 18, 18]", "[]"))).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
});

it.skipIf(available.status !== 0).each(["mandarin", undefined] as const)(
  "feeds only 310 seconds from a two-hour file to Whisper and restores Part offsets (%s)", async profile => {
    const script = packages
      .replace("return [11, 18, 18]", "return (7 for i in range(1029))")
      .replace('assert kw["language"] == "zh" and kw["vad_filter"] and kw["word_timestamps"]',
        profile ? 'assert kw["language"] == "zh" and kw["vad_filter"]' : 'assert kw["language"] in (None, "en")')
      .replace("words=words)], None", 'words=words)], SimpleNamespace(language="en")')
      .replace("words=None)], None", 'words=None)], SimpleNamespace(language="en")');
    const progress: number[] = [];
    const totals = new Set<number | undefined>();
    const result = await runManagedAsrRuntime(python, "fixture", "fixture.m4a", {
      executionProfile: { device: "cpu", computeType: "int8" }, profile, durationSeconds: 7200,
      range: { start_seconds: 3600, end_seconds: 3900 },
      onProgress: event => {
        if (event.stage === "transcribing") {
          totals.add(event.durationSeconds);
          progress.push(event.endSeconds);
        }
      },
      spawnFn(exe, args, options) {
        const input = [...args];
        input[0] = "-IBS";
        input[2] = script + input[2];
        return spawn(exe, input, options);
      },
    });
    expect(result.language).toBe(profile ? "zh" : "en");
    expect(result.processedSeconds).toBe(310);
    expect(result.segments[0].from).toBe(3595.25);
    expect(result.segments.at(-1)?.to).toBe(3905);
    expect(result.segments).toHaveLength(15);
    expect([...totals]).toEqual([310]);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(310);
  },
);

it("keeps decimal endpoints exactly at the uncalibrated 120 second budget", () => {
  expect(recognitionWindow({ start_seconds: 5.1, end_seconds: 115.1 }, 200).seconds).toBe(120);
});

it.skipIf(available.status !== 0)("charges only decoded padding", async () => {
  const range = { start_seconds: 36, end_seconds: 44 };
  const result = await fixture(packages, range);
  expect(result.processedSeconds).toBe(16);
  expect(result.segments.at(-1)?.to).toBe(47);
});

it.skipIf(available.status !== 0).each([
  [packages, 60], [packages.replace("16000 * frame", "17000 * frame"), 44],
] as const)("rejects missing requested audio or a broken timeline (%#)", async (script, end_seconds) => {
  await expect(fixture(script, { start_seconds: 36, end_seconds }))
    .rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});

it("rejects a cue that overlaps the request but escapes the input window, or an impossible sample count", () => {
  const range = recognitionWindow({ start_seconds: 30, end_seconds: 31 }, 60);
  const parse = (start: number, end: number, samples?: number) => parseAsrNdjson([
    { type: "meta", language: "zh" },
    { type: "segment", start, end, text: "API" },
    { type: "done", count: 1, samples },
  ].map(row => JSON.stringify(row)).join("\n"), range);
  expect(() => parse(0, 31)).toThrow();
  expect(parse(25, 36, 176000).processedSeconds).toBe(11);
  for (const data of [[0, 31, 176000], [30, 37, 176000], [30, 35, 160000.5], [30, 34, 176001], [30, 35, 150000]]) {
    expect(() => parse(data[0], data[1], data[2])).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
  }
});

it.skipIf(available.status !== 0)("keeps exact decimal cue boundaries after adding the Part offset", async () => {
  const end = await fixture(packages, { start_seconds: 5.9, end_seconds: 6.2 });
  expect(end.segments[0].to).toBe(11.2);
  const start = await fixture(packages.replaceAll("start=0.25, end=n", "start=5.4, end=n"),
    { start_seconds: 5.2, end_seconds: 5.6 });
  expect(start.segments[0].from).toBe(5.6);
});

it.skipIf(available.status !== 0).each([
  [packages, 120], [packages.replace("16000 * frame", "17000 * frame"), 47],
] as const)("rejects short or discontinuous whole tracks before they can answer a range (%#)", async (script, duration) => {
  await expect(fixture(script, undefined, [], duration)).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});

it.skipIf(available.status !== 0)("bounds automatic inference even when both durations understate decoded audio", async () => {
  const oversized = packages.replace("[11, 18, 18]", "[20] * 6 + [1]");
  const exact = packages.replace("[11, 18, 18]", "[20] * 6");
  await expect(fixture(oversized, undefined, [], 120, "mandarin", 120)).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
  expect((await fixture(exact, undefined, [], 120, "mandarin", 120)).processedSeconds).toBe(120);
  expect((await fixture(oversized, undefined, [], 120)).processedSeconds).toBe(121);
});

it.skipIf(available.status !== 0)("validates the classic whole audio while keeping one language-detecting Whisper call", async () => {
  const script = packages + `
sys.modules["numpy"].frombuffer = lambda buf,dtype: buf.cast("f")
class Classic:
    def __init__(self, root, **kw): assert kw["local_files_only"]
    def transcribe(self, data, **kw):
        assert len(data) == 47 * 16000 and kw == {"beam_size":5}
        return [SimpleNamespace(text="hello", start=1, end=2)], SimpleNamespace(language="en")
sys.modules["faster_whisper"].WhisperModel = Classic
`;
  expect(await fixture(script, undefined, [], 47, "classic")).toEqual({
    processedSeconds: 47, language: "en", segments: [{ from: 1, to: 2, content: "hello" }],
  });
  await expect(fixture(script, undefined, [], 45, "classic", 46)).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
  await expect(fixture(script, undefined, [], 120, "classic")).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
});
