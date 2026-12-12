import { spawn, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { runManagedAsrRuntime } from "../src/asr/transcription.js";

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
    def __init__(self, size): self.size = size
    def to_ndarray(self): return self
    def ravel(self): return self
    def astype(self, dtype): return self
    def __truediv__(self, divisor): return array("f", [0]) * (self.size * 16000)
class Resampler:
    def __init__(self, **options): assert options["rate"] == 16000
    def resample(self, frame): return [Frame(frame)] if frame else []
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

it.skipIf(available.status !== 0)("restores Part seconds after a speech gap and a continuous window without losing the tail", async () => {
  const progress: string[] = [];
  const run = (script: string) => runManagedAsrRuntime(python, "fixture", "fixture.m4a", {
    executionProfile: { device: "cpu", computeType: "int8" }, profile: "mandarin", durationSeconds: 47,
    onProgress: event => progress.push(event.stage),
    spawnFn(exe, args, options) {
      const input = [...args];
      input[0] = "-IBS";
      input[2] = script + input[2];
      return spawn(exe, input, options);
    },
  });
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
