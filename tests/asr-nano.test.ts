import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("../src/asr/nano-manifest.js", async () => {
  const { createHash } = await import("node:crypto");
  return { nanoFiles: [{ name: "model.pt", size: 4, sha256: createHash("sha256").update("test").digest("hex") }] };
});

const python = process.platform === "win32" ? "python" : "python3";
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR };
const available = spawnSync(python, ["-IB", "-c", "import venv"], { env, timeout: 5000, windowsHide: true });

it.skipIf(available.status !== 0)("runs the embedded adapter through an existing interpreter with offline fixture packages", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nano-home-"));
  const root = path.join(home, "existing");
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("BILIBILI_SESSDATA", "local-fixture");
  try {
    const { deriveAsrPaths, venvPythonExe } = await import("../src/asr/state.js");
    const { connectNano, unlinkProvider } = await import("../src/asr/management.js");
    const { RecognitionBudget } = await import("../src/asr/policy.js");
    const { savePreset } = await import("../src/asr/selection.js");
    const { transcribeVideoPart } = await import("../src/asr/transcription.js");
    expect(os.homedir()).toBe(home);
    expect(deriveAsrPaths().root.startsWith(home + path.sep)).toBe(true);
    const make = spawnSync(python, ["-IB", "-m", "venv", "--without-pip", "--copies", root], {
      env: { ...env, HOME: home, USERPROFILE: home }, windowsHide: true, timeout: 10_000,
    });
    expect(make.status).toBe(0);
    const interpreter = venvPythonExe(root);
    const getSite = spawnSync(interpreter, ["-IB", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], {
      env, encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    const site = getSite.stdout.trim();
    expect(path.resolve(site).startsWith(root + path.sep)).toBe(true);
    fs.writeFileSync(path.join(site, "torch.py"), "def from_numpy(data): return data");
    fs.writeFileSync(path.join(site, "numpy.py"), `
float32 = "float32"
def zeros(size, dtype): return [0] * size
empty = zeros
`);
    fs.writeFileSync(path.join(site, "av.py"), `
class Source:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def decode(self, audio):
        import os
        if os.path.exists(os.path.join(os.path.dirname(__file__), "short")): return [1]
        return range(16) if os.path.exists(os.path.join(os.path.dirname(__file__), "long")) else range(4)
def open(name, **options):
    assert options["options"]["protocol_whitelist"] == "file"
    return Source()
class AudioResampler:
    def __init__(self, **kwargs): assert kwargs["rate"] == 16000
    def resample(self, frame): return [self] if frame is not None else []
    def to_ndarray(self): return self
    def ravel(self): return self
    def astype(self, dtype): return self
    def __truediv__(self, value): return [0] * (8 * 16000)
`);
    fs.writeFileSync(path.join(site, "funasr.py"), `
import sys, os
from types import SimpleNamespace
try: sys.audit("subprocess.Popen", "ffmpeg", ["ffmpeg", "-version"], None, None)
except FileNotFoundError: pass
else: raise AssertionError()
print("library noise")
class AutoModel:
    def __init__(self, model, **cfg):
        assert sys.flags.isolated and sys.dont_write_bytecode
        assert "BILIBILI_SESSDATA" not in os.environ
        assert cfg["disable_update"] and not cfg["trust_remote_code"]
        assert os.environ["HF_HUB_OFFLINE"] == "1"
        assert open(os.path.join(model, "model.pt")).read() == "test"
        try: sys.audit("socket.connect", None, None)
        except RuntimeError: pass
        else: raise AssertionError()
        self.model = self
        self.device = SimpleNamespace(type=cfg["device"])
    def parameters(self): yield self
    def generate(self, input, **kwargs):
        if os.path.exists(os.path.join(os.path.dirname(__file__), "malformed")): return [None]
        return [{"text":str(len(input[0])//16000)}]
`);
    const directory = path.join(home, "original");
    fs.mkdirSync(path.join(directory, "Qwen3-0.6B"), { recursive: true });
    fs.writeFileSync(path.join(directory, "model.pt"), "test");
    const external = () => fs.readdirSync(root, { recursive: true }).map(String).sort();
    const initial = external();
    await connectNano({ kind: "funasr", python: interpreter, directory, device: "cpu" });
    let file = "";
    const run = (automatic?: "smart", durationSeconds = 32) => transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 7, durationSeconds },
      {
        automatic,
        getPlayback: async () => ({ candidates: [{ url: "https://fixture.invalid", mimeType: "audio/mp4", bandwidth: 1, representationId: 1 }] }),
        downloadAudio: async (_, audio) => { file = audio; fs.writeFileSync(audio, "fixture"); },
      },
    );
    const result = await run();
    expect(result?.segments).toEqual([
      { content: "30", from: 0, to: 30 },
      { content: "2", from: 30, to: 32 },
    ]);
    expect(result?.asr.timing).toBe("fixed_window");
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    const long = path.join(site, "long");
    savePreset("smart");
    const record = vi.spyOn(RecognitionBudget.prototype, "record");
    const short = path.join(site, "short");
    try {
      fs.writeFileSync(short, "");
      await expect.soft(run("smart", 60)).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
      expect.soft(record).not.toHaveBeenCalled();
      fs.unlinkSync(short);
      await run("smart", 33);
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.any(String), 32, expect.any(Number));
    } finally {
      record.mockRestore();
    }
    fs.writeFileSync(long, "");
    await expect(run("smart")).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    expect((await run())?.segments.at(-1)?.to).toBe(128);
    expect((await run("smart", 128))?.processedSeconds).toBe(128);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    fs.unlinkSync(long);
    const bad = path.join(site, "malformed");
    fs.writeFileSync(bad, "");
    await expect(run()).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    fs.unlinkSync(bad);
    unlinkProvider();
    expect(external()).toEqual(initial);
    expect(fs.readFileSync(path.join(directory, "model.pt"), "utf8")).toBe("test");
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
