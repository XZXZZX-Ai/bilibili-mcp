import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_ASR_STDOUT_BYTES } from "../src/asr/limits.js";
import type { AsrProgressEvent } from "../src/asr/progress.js";
import {
  MAX_PTS_JITTER_SAMPLES,
  SEEK_PREROLL_SECONDS,
  WHISPER_SAMPLE_RATE,
  WHISPER_WORKER_SCRIPT,
} from "../src/asr/whisper.js";
import {
  EphemeralAsrWorker,
  WORKER_ERROR_CODES,
  WORKER_PYTHON_LIMITS,
  buildWorkerRuntimeEnv,
  mapWorkerErrorFrame,
  parseWorkerReadyFrame,
  parseWorkerResponseFrame,
  type WorkerEngineSpec,
} from "../src/asr/worker.js";
import { AsrError } from "../src/utils/errors.js";

const python = process.platform === "win32" ? "python" : "python3";
const pythonProbe = spawnSync(python, ["-IBS", "-c", "import array, contextlib, fractions, json, queue, threading"], {
  env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR },
  timeout: 5_000,
  windowsHide: true,
});
const hasPython = pythonProbe.status === 0;

const activeWorkers = new Set<EphemeralAsrWorker>();
const rawChildren = new Set<ChildProcess>();

afterEach(async () => {
  for (const worker of activeWorkers) {
    await worker.dispose();
  }
  activeWorkers.clear();
  for (const child of rawChildren) {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
  }
  rawChildren.clear();
});

function trackWorker(worker: EphemeralAsrWorker): EphemeralAsrWorker {
  activeWorkers.add(worker);
  return worker;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function expectPidDead(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

async function waitForPidDead(pid: number, maxWaitMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    if (!isPidAlive(pid)) {
      return Date.now() - started;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expectPidDead(pid);
  return Date.now() - started;
}

function makeSpec(overrides: Partial<WorkerEngineSpec> = {}): WorkerEngineSpec {
  return {
    engine: "faster-whisper",
    providerIdentity: "provider-a",
    scopeFingerprint: "scope-anon",
    pythonExecutable: python,
    modelPath: "C:/fake-models/faster-whisper-small",
    device: "cpu",
    computeType: "int8",
    ...overrides,
  };
}

interface MockWorkerBehavior {
  readyDelayMs?: number;
  readyLoadMs?: number;
  readyFrameOverride?: string;
  trailingAfterReady?: string;
  hangAfterInit?: boolean;
  exitBeforeReadyCode?: number;
  ignoreShutdown?: boolean;
  jobs?: Record<
    number,
    | { kind: "ok"; language?: string | null; text?: string; samples?: number; activeSpeechSeconds?: number | null; limitations?: string[]; delayMs?: number; trailingLine?: string }
    | { kind: "error"; code: string; reason: string }
    | { kind: "raw"; lines: string[] }
    | { kind: "oversized"; bytes: number }
    | { kind: "crash"; exitCode?: number }
    | { kind: "hang"; sleepSeconds?: number }
  >;
}

function buildMockPythonWorker(behavior: MockWorkerBehavior = {}): string {
  const cfg = JSON.stringify(behavior);
  return `
import json, os, queue, sys, threading, time

cfg = json.loads(${JSON.stringify(cfg)})
cmd_q = queue.Queue()

def _watch():
    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                os._exit(0)
            cmd_q.put(line)
    except BaseException:
        os._exit(0)

threading.Thread(target=_watch, daemon=True).start()

def emit(obj):
    print(json.dumps(obj, ensure_ascii=True), flush=True)

init_line = cmd_q.get(timeout=10)
init = json.loads(init_line)
assert init["type"] == "init"

if cfg.get("exitBeforeReadyCode") is not None:
    sys.exit(int(cfg["exitBeforeReadyCode"]))

if cfg.get("hangAfterInit"):
    time.sleep(30)

if cfg.get("readyDelayMs"):
    time.sleep(cfg["readyDelayMs"] / 1000.0)

if cfg.get("readyFrameOverride") is not None:
    print(cfg["readyFrameOverride"], flush=True)
else:
    emit({"type": "ready", "engine": init["engine"], "load_ms": cfg.get("readyLoadMs", 17)})

if cfg.get("trailingAfterReady") is not None:
    print(cfg["trailingAfterReady"], flush=True)

jobs = cfg.get("jobs") or {}
job_num = 0
while True:
    raw = cmd_q.get(timeout=30)
    msg = json.loads(raw)
    if msg["type"] == "shutdown":
        if cfg.get("ignoreShutdown"):
            time.sleep(30)
        break
    if msg["type"] in ("reserve", "release"):
        continue
    assert msg["type"] == "transcribe"
    job_num += 1
    req_id = msg["id"]
    action = jobs.get(str(job_num), {"kind": "ok"})
    kind = action.get("kind", "ok")
    if kind == "hang":
        time.sleep(action.get("sleepSeconds", 30))
        continue
    if kind == "crash":
        os._exit(int(action.get("exitCode", 7)))
    if kind == "oversized":
        chunk = "x" * int(action["bytes"])
        sys.stdout.write(chunk + "\\n")
        sys.stdout.flush()
        time.sleep(5)
        continue
    if kind == "raw":
        for raw_line in action["lines"]:
            sys.stdout.write(raw_line + "\\n")
        sys.stdout.flush()
        continue
    if kind == "error":
        emit({"type": "error", "id": req_id, "code": action["code"], "reason": action["reason"]})
        continue
    if action.get("delayMs"):
        time.sleep(action["delayMs"] / 1000.0)
    first = int(msg["first_sample"])
    samples = int(action.get("samples", 10 * ${WHISPER_SAMPLE_RATE}))
    start = first / ${WHISPER_SAMPLE_RATE} + 0.5
    end = min((first + samples) / ${WHISPER_SAMPLE_RATE}, start + 2.0)
    emit({"type": "meta", "id": req_id, "language": action.get("language", "zh")})
    text = action.get("text", f"job-{job_num}:pid={os.getpid()}:bias={msg['biasing_prompt']}:budget={msg['max_audio_samples']}")
    emit({"type": "segment", "id": req_id, "start": start, "end": end, "text": text})
    emit({
        "type": "done",
        "id": req_id,
        "count": 1,
        "samples": samples,
        "active_speech_seconds": action.get("activeSpeechSeconds"),
        "limitations": action.get("limitations", []),
        "infer_ms": 23,
    })
    if action.get("trailingLine") is not None:
        sys.stdout.write(action["trailingLine"] + "\\n")
        sys.stdout.flush()
`;
}

interface FakeWhisperEnvOptions {
  totalSeconds?: number;
  initialPtsSamples?: number;
  jitterSamples?: number[];
  durationAfterVad?: number | null;
  outOfBoundsSegments?: boolean;
  sleepInTranscribeSeconds?: number;
  expectedBiasHistory?: Array<string | null>;
}

function buildFakeWhisperPreamble(opts: FakeWhisperEnvOptions = {}): string {
  const cfg = JSON.stringify({
    totalSeconds: opts.totalSeconds ?? 20,
    initialPtsSamples: opts.initialPtsSamples ?? 0,
    jitterSamples: opts.jitterSamples ?? [],
    durationAfterVad: opts.durationAfterVad === undefined ? null : opts.durationAfterVad,
    outOfBoundsSegments: opts.outOfBoundsSegments ?? false,
    sleepInTranscribeSeconds: opts.sleepInTranscribeSeconds ?? 0,
  });
  return `
import json as _json, sys as _sys, time as _time
from array import array as _array
from fractions import Fraction as _Fraction
from types import SimpleNamespace as _NS

_fcfg = _json.loads(${JSON.stringify(cfg)})
_fstate = {"model_inits": 0, "open_handles": 0, "seeks": 0, "prompts": []}

class _Frame:
    def __init__(self, samples, pts, time_base):
        self._samples = samples
        self.pts = pts
        self.time_base = time_base
    def to_ndarray(self): return self
    def ravel(self): return self
    def astype(self, dtype): return self
    def __truediv__(self, divisor):
        return _array("f", [0.0]) * self._samples

class _Source:
    def __init__(self):
        self._start = _fcfg["initialPtsSamples"]
        self.streams = _NS(audio=[_NS(time_base=_Fraction(1, 48000))])
    def __enter__(self):
        _fstate["open_handles"] += 1
        return self
    def __exit__(self, *args):
        _fstate["open_handles"] -= 1
    def seek(self, offset, backward=False, stream=None):
        assert backward is True
        _fstate["seeks"] += 1
        tb = float(stream.time_base) if stream is not None else 1.0 / 1_000_000
        landed = max(0.0, offset * tb - 0.5)
        self._start = int(round(landed * ${WHISPER_SAMPLE_RATE}))
    def decode(self, audio):
        assert audio == 0
        total = int(round(_fcfg["totalSeconds"] * ${WHISPER_SAMPLE_RATE}))
        step = ${WHISPER_SAMPLE_RATE}
        pos = self._start
        idx = 0
        while pos < total:
            size = min(step, total - pos)
            yield (pos, size, idx)
            pos += size
            idx += 1

def _open_av(file, format, options):
    assert format == "mov" and options["protocol_whitelist"] == "file"
    _fstate["last_audio_path"] = file
    if file == "missing.m4a":
        raise FileNotFoundError("no such file")
    return _Source()

class _Resampler:
    def __init__(self, **kw):
        assert kw["rate"] == ${WHISPER_SAMPLE_RATE}
    def resample(self, frame):
        if frame is None:
            return []
        pos, size, idx = frame
        jitters = _fcfg["jitterSamples"]
        jitter = jitters[idx % len(jitters)] if jitters and idx > 0 else 0
        return [_Frame(size, pos + jitter, _Fraction(1, ${WHISPER_SAMPLE_RATE}))]

class _FakeBuf:
    def __init__(self, arr): self._arr = arr
    def __len__(self): return len(self._arr)
    def __getitem__(self, item): return self._arr[item]

_sys.modules["av"] = _NS(open=_open_av, AudioResampler=_Resampler, time_base=1_000_000)
_sys.modules["numpy"] = _NS(float32="float32", frombuffer=lambda buf, dtype: _FakeBuf(buf.cast("f")))

class _WhisperModel:
    def __init__(self, root, **kw):
        assert kw["local_files_only"] is True
        assert kw["cpu_threads"] == 4
        _fstate["model_inits"] += 1
        _fstate["model_root"] = root
    def transcribe(self, data, **kw):
        assert _fstate["open_handles"] == 0, f"av handle leaked open: {_fstate['open_handles']}"
        assert kw["language"] is None
        assert kw["vad_filter"] is True
        assert kw["condition_on_previous_text"] is False
        if _fcfg["sleepInTranscribeSeconds"] > 0:
            _time.sleep(_fcfg["sleepInTranscribeSeconds"])
        prompt = kw.get("initial_prompt")
        _fstate["prompts"].append(prompt)
        n = len(data) / ${WHISPER_SAMPLE_RATE}
        if _fcfg["outOfBoundsSegments"]:
            segs = [
                _NS(text="clamped-low", start=-1.5, end=0.5),
                _NS(text="clamped-high", start=n + 3.0, end=n + 5.0),
            ]
        else:
            label = f"inits={_fstate['model_inits']}|prompt={prompt}|handles={_fstate['open_handles']}"
            segs = [_NS(text=label, start=0.25, end=min(n, 2.5))]
        info = _NS(language="zh", duration_after_vad=_fcfg["durationAfterVad"])
        return segs, info

_sys.modules["faster_whisper"] = _NS(WhisperModel=_WhisperModel)
`;
}

describe.skipIf(!hasPython)("EphemeralAsrWorker lifecycle and stdio NDJSON protocol", () => {
  it("cold-spawns once without model paths in argv and reuses the warm worker on subsequent calls", async () => {
    const capturedArgvs: string[][] = [];
    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        startupTimeoutMs: 10_000,
        pythonLimitsPrefix: WORKER_PYTHON_LIMITS,
        scriptBuilder: () => buildMockPythonWorker({ readyLoadMs: 42 }),
        spawnFn(command, args, options) {
          capturedArgvs.push([command, ...(args ?? [])]);
          return spawn(command, args ?? [], options);
        },
      }),
    );

    const spec = makeSpec({ modelPath: "C:/secret-dir/private-whisper-model" });
    expect(worker.getState()).toBe("stopped");
    expect(worker.getActivePid()).toBeUndefined();

    const r1 = await worker.reserve(spec);
    expect(r1.modelReused).toBe(false);
    expect(r1.loadMs).toBe(42);
    expect(worker.getState()).toBe("reserved");
    const pid1 = worker.getActivePid();
    expect(pid1).toBeTypeOf("number");
    expect(capturedArgvs).toHaveLength(1);
    expect(capturedArgvs[0].join(" ")).not.toContain("private-whisper-model");
    expect(capturedArgvs[0].join(" ")).not.toContain("secret-dir");

    await expect(worker.reserve(spec)).rejects.toMatchObject({ code: "ASR_BUSY" });

    const progress: AsrProgressEvent[] = [];
    const out1 = await r1.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 10,
      maxAudioSeconds: 120,
      biasingPrompt: "PyTorch CUDA",
      timeoutMs: 10_000,
      onProgress: (event) => progress.push(event),
    });
    expect(out1.language).toBe("zh");
    expect(out1.processedSeconds).toBe(10);
    expect(out1.diagnostics).toEqual({ modelReused: false, loadMs: 42, inferMs: 23 });
    expect(out1.segments).toHaveLength(1);
    expect(out1.segments[0].content).toContain(`pid=${pid1}`);
    expect(out1.segments[0].content).toContain("bias=PyTorch CUDA");
    expect(out1.segments[0].content).toContain(`budget=${120 * WHISPER_SAMPLE_RATE}`);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[0]).toEqual({
      stage: "transcribing",
      segmentCount: 0,
      endSeconds: 0,
      durationSeconds: 10,
    });
    expect(progress[1]).toMatchObject({
      stage: "transcribing",
      segmentCount: 1,
      durationSeconds: 10,
    });

    await r1.release();
    await r1.release();
    expect(worker.getState()).toBe("idle");
    expect(worker.getActivePid()).toBe(pid1);

    const r2 = await worker.reserve(spec);
    expect(r2.modelReused).toBe(true);
    expect(r2.loadMs).toBe(0);
    expect(worker.getActivePid()).toBe(pid1);
    expect(capturedArgvs).toHaveLength(1);

    const out2 = await r2.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 10,
      timeoutMs: 10_000,
    });
    expect(out2.diagnostics).toEqual({ modelReused: true, loadMs: 0, inferMs: 23 });
    expect(out2.segments).toHaveLength(1);
    expect(out2.segments[0].content).toContain(`pid=${pid1}`);
    expect(out2.segments[0].content).toContain("bias=None");
    expect(out2.segments[0].content).toContain("budget=None");

    await r2.release();
    await worker.dispose();
    expect(worker.getState()).toBe("stopped");
    expect(worker.getActivePid()).toBeUndefined();
    expectPidDead(pid1!);
  });

  it("terminates an idle worker on idleTtlMs expiry with zero live PIDs (including kill escalation)", async () => {
    for (const ignoreShutdown of [false, true]) {
      const worker = trackWorker(
        new EphemeralAsrWorker({
          idleTtlMs: 120,
          startupTimeoutMs: 10_000,
          pythonLimitsPrefix: "",
          scriptBuilder: () => buildMockPythonWorker({ ignoreShutdown }),
        }),
      );
      const res = await worker.reserve(makeSpec());
      const pid = worker.getActivePid()!;
      expect(pid).toBeTypeOf("number");
      await res.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
      await res.release();
      expect(worker.getState()).toBe("idle");

      const elapsed = await waitForPidDead(pid, 2_500);
      expect(elapsed).toBeLessThan(2_500);
      expect(worker.getState()).toBe("stopped");
      expect(worker.getActivePid()).toBeUndefined();
      expectPidDead(pid);
    }
  });

  it("exits WHISPER_WORKER_SCRIPT immediately (< 1s) on parent stdin EOF even mid-inference", async () => {
    const script =
      buildFakeWhisperPreamble({ sleepInTranscribeSeconds: 30 }) + WHISPER_WORKER_SCRIPT;
    const child = spawn(python, ["-IBS", "-c", script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    rawChildren.add(child);
    const pid = child.pid!;
    expect(pid).toBeTypeOf("number");

    const readyLine = await new Promise<string>((resolve, reject) => {
      let buf = "";
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) resolve(buf.slice(0, nl).trim());
      });
      child.stdin.write(
        `${JSON.stringify({
          type: "init",
          engine: "faster-whisper",
          model_path: "fixture",
          device: "cpu",
          compute_type: "int8",
          idle_ttl_ms: 120_000,
        })}\n`,
      );
    });
    expect(parseWorkerReadyFrame(readyLine, "faster-whisper").engine).toBe("faster-whisper");

    child.stdin.write(
      `${JSON.stringify({
        type: "transcribe",
        id: 1,
        audio_path: "fixture.m4a",
        first_sample: 0,
        limit_sample: null,
        max_audio_samples: null,
        max_active_speech_samples: null,
        biasing_prompt: null,
      })}\n`,
    );

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(isPidAlive(pid)).toBe(true);

    const eofStarted = Date.now();
    child.stdin.end();
    const exitElapsed = await waitForPidDead(pid, 1_000);
    expect(Date.now() - eofStarted).toBeLessThan(1_000);
    expect(exitElapsed).toBeLessThan(1_000);
    expectPidDead(pid);
  });

  it("tears down old worker and cold-spawns on provider, model, device, computeType, or scope change and explicit invalidation", async () => {
    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker(),
      }),
    );

    const variants: WorkerEngineSpec[] = [
      makeSpec({ providerIdentity: "p1", scopeFingerprint: "anon", modelPath: "m1", device: "cpu", computeType: "int8" }),
      makeSpec({ providerIdentity: "p2", scopeFingerprint: "anon", modelPath: "m1", device: "cpu", computeType: "int8" }),
      makeSpec({ providerIdentity: "p2", scopeFingerprint: "acct:abc", modelPath: "m1", device: "cpu", computeType: "int8" }),
      makeSpec({ providerIdentity: "p2", scopeFingerprint: "acct:abc", modelPath: "m2", device: "cpu", computeType: "int8" }),
      makeSpec({ providerIdentity: "p2", scopeFingerprint: "acct:abc", modelPath: "m2", device: "cuda", computeType: "float16" }),
    ];

    expect(variants).toHaveLength(5);
    let previousPid: number | undefined;
    for (const spec of variants) {
      const res = await worker.reserve(spec);
      expect(res.modelReused).toBe(false);
      const pid = worker.getActivePid()!;
      expect(pid).toBeTypeOf("number");
      if (previousPid !== undefined) {
        expect(pid).not.toBe(previousPid);
        expectPidDead(previousPid);
      }
      await res.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
      await res.release();
      previousPid = pid;
    }

    await worker.invalidateForScope("acct:def");
    expect(worker.getState()).toBe("stopped");
    expectPidDead(previousPid!);

    const resAfterScope = await worker.reserve(variants[0]);
    const syncPid = worker.getActivePid()!;
    await resAfterScope.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await resAfterScope.release();
    expect(worker.getState()).toBe("idle");

    worker.disposeSync();
    expect(worker.getState()).toBe("stopped");
    expect(worker.getActivePid()).toBeUndefined();
    await waitForPidDead(syncPid, 1_000);
    expectPidDead(syncPid);
  });

  it("kills a speculative cold worker when released without transcribe() while preserving warm workers", async () => {
    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker(),
      }),
    );
    const spec = makeSpec();

    const speculative = await worker.reserve(spec);
    expect(speculative.modelReused).toBe(false);
    const coldPid = worker.getActivePid()!;
    expect(coldPid).toBeTypeOf("number");
    await speculative.release();
    expect(worker.getState()).toBe("stopped");
    expect(worker.getActivePid()).toBeUndefined();
    expectPidDead(coldPid);

    const used = await worker.reserve(spec);
    expect(used.modelReused).toBe(false);
    const warmPid = worker.getActivePid()!;
    await used.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await used.release();
    expect(worker.getState()).toBe("idle");

    const warmUnused = await worker.reserve(spec);
    expect(warmUnused.modelReused).toBe(true);
    expect(worker.getActivePid()).toBe(warmPid);
    await warmUnused.release();
    expect(worker.getState()).toBe("idle");
    expect(worker.getActivePid()).toBe(warmPid);
    expect(isPidAlive(warmPid)).toBe(true);
  });

  it("kills worker on timeout, abort, crash, oversized stdout, and malformed frames while preserving warm worker on recoverable errors", async () => {
    const spec = makeSpec();

    const recoverableWorker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildMockPythonWorker({
            jobs: {
              1: { kind: "error", code: "ASR_BUDGET_EXCEEDED", reason: "audio_budget_exceeded" },
              2: { kind: "error", code: "ASR_AUDIO_UNAVAILABLE", reason: "pts_discontinuity" },
              3: { kind: "ok", text: "warm-after-recoverable" },
            },
          }),
      }),
    );

    const r1 = await recoverableWorker.reserve(spec);
    const warmPid = recoverableWorker.getActivePid()!;
    await expect(
      r1.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, maxAudioSeconds: 5, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    await r1.release();
    expect(recoverableWorker.getState()).toBe("idle");
    expect(recoverableWorker.getActivePid()).toBe(warmPid);

    const r2 = await recoverableWorker.reserve(spec);
    expect(r2.modelReused).toBe(true);
    await expect(
      r2.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
    await r2.release();
    expect(recoverableWorker.getState()).toBe("idle");

    const r3 = await recoverableWorker.reserve(spec);
    expect(r3.modelReused).toBe(true);
    const out3 = await r3.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    expect(out3.segments).toHaveLength(1);
    expect(out3.segments[0].content).toBe("warm-after-recoverable");
    await r3.release();
    expect(recoverableWorker.getActivePid()).toBe(warmPid);

    const timeoutWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ jobs: { 1: { kind: "hang", sleepSeconds: 30 } } }),
      }),
    );
    const rt = await timeoutWorker.reserve(spec);
    const timeoutPid = timeoutWorker.getActivePid()!;
    await expect(
      rt.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 150 }),
    ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_TIMEOUT" });
    expect(timeoutWorker.getState()).toBe("stopped");
    expectPidDead(timeoutPid);
    await rt.release();

    const abortWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ jobs: { 1: { kind: "hang", sleepSeconds: 30 } } }),
      }),
    );
    const ra = await abortWorker.reserve(spec);
    const abortPid = abortWorker.getActivePid()!;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    await expect(
      ra.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(abortWorker.getState()).toBe("stopped");
    expectPidDead(abortPid);
    await ra.release();

    const startupAbortWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ hangAfterInit: true }),
      }),
    );
    const startupController = new AbortController();
    const startupPromise = startupAbortWorker.reserve(spec, startupController.signal);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const startupPid = startupAbortWorker.getActivePid()!;
    expect(startupPid).toBeTypeOf("number");
    startupController.abort();
    await expect(startupPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(startupAbortWorker.getState()).toBe("stopped");
    expectPidDead(startupPid);

    const crashWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ jobs: { 1: { kind: "crash", exitCode: 9 } } }),
      }),
    );
    const rc = await crashWorker.reserve(spec);
    const crashPid = crashWorker.getActivePid()!;
    await expect(
      rc.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
    expect(crashWorker.getState()).toBe("stopped");
    expectPidDead(crashPid);

    const overflowWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildMockPythonWorker({ jobs: { 1: { kind: "oversized", bytes: MAX_ASR_STDOUT_BYTES + 4096 } } }),
      }),
    );
    const ro = await overflowWorker.reserve(spec);
    const overflowPid = overflowWorker.getActivePid()!;
    await expect(
      ro.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    expect(overflowWorker.getState()).toBe("stopped");
    expectPidDead(overflowPid);

    const malformedWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildMockPythonWorker({
            jobs: {
              1: {
                kind: "raw",
                lines: [
                  JSON.stringify({
                    type: "error",
                    id: 1,
                    code: "ASR_AUDIO_UNAVAILABLE",
                    reason: "C:\\Users\\alice\\secret.m4a",
                  }),
                ],
              },
            },
          }),
      }),
    );
    const rm = await malformedWorker.reserve(spec);
    const malformedPid = malformedWorker.getActivePid()!;
    const err = await rm
      .transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 })
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(AsrError);
    if (err instanceof AsrError) {
      expect(err.code).toBe("ASR_OUTPUT_INVALID");
      expect(err.message).not.toContain("alice");
      expect(err.message).not.toContain("secret.m4a");
    }
    expect(malformedWorker.getState()).toBe("stopped");
    expectPidDead(malformedPid);
  });

  it("handles startup failures, concurrent reserve ASR_BUSY, busy invalidation, short-audio recoverability, and protocol violations", async () => {
    const spec = makeSpec();

    const slowBootWorker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        startupTimeoutMs: 10_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ readyDelayMs: 200 }),
      }),
    );
    const firstReserve = slowBootWorker.reserve(spec);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expect(slowBootWorker.reserve(spec)).rejects.toMatchObject({ code: "ASR_BUSY" });
    const booted = await firstReserve;
    await booted.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await booted.release();

    const startupTimeoutWorker = trackWorker(
      new EphemeralAsrWorker({
        startupTimeoutMs: 150,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ hangAfterInit: true }),
      }),
    );
    await expect(startupTimeoutWorker.reserve(spec)).rejects.toMatchObject({
      code: "ASR_TRANSCRIPTION_TIMEOUT",
    });
    expect(startupTimeoutWorker.getState()).toBe("stopped");

    const trailingReadyWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildMockPythonWorker({ trailingAfterReady: '{"type":"unexpected","id":1}' }),
      }),
    );
    await expect(trailingReadyWorker.reserve(spec)).rejects.toMatchObject({
      code: "ASR_OUTPUT_INVALID",
    });
    expect(trailingReadyWorker.getState()).toBe("stopped");

    const missingExeWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker(),
      }),
    );
    const secretExe = "C:/nonexistent-secret-dir-999/missing-python.exe";
    const missingErr = await missingExeWorker
      .reserve(makeSpec({ pythonExecutable: secretExe }))
      .catch((caught: unknown) => caught);
    expect(missingErr).toBeInstanceOf(AsrError);
    if (missingErr instanceof AsrError) {
      expect(missingErr.code).toBe("ASR_TRANSCRIPTION_FAILED");
      expect(missingErr.message).not.toContain("nonexistent-secret-dir-999");
    }

    const busyInvalidateWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker({ jobs: { 1: { kind: "hang", sleepSeconds: 30 } } }),
      }),
    );
    const rb = await busyInvalidateWorker.reserve(spec);
    const busyPid = busyInvalidateWorker.getActivePid()!;
    const inFlight = rb.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await busyInvalidateWorker.invalidate("provider_changed");
    await expect(inFlight).rejects.toMatchObject({ code: "ASR_NOT_READY" });
    expect(busyInvalidateWorker.getState()).toBe("stopped");
    expectPidDead(busyPid);
    await rb.release();

    const shortAudioWorker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildMockPythonWorker({
            jobs: {
              1: { kind: "ok", samples: 3 * WHISPER_SAMPLE_RATE },
              2: { kind: "ok", samples: 10 * WHISPER_SAMPLE_RATE, text: "recovered-after-short" },
            },
          }),
      }),
    );
    const rs1 = await shortAudioWorker.reserve(spec);
    const shortPid = shortAudioWorker.getActivePid()!;
    await expect(
      rs1.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
    await rs1.release();
    expect(shortAudioWorker.getState()).toBe("idle");
    const rs2 = await shortAudioWorker.reserve(spec);
    expect(rs2.modelReused).toBe(true);
    expect(shortAudioWorker.getActivePid()).toBe(shortPid);
    const recovered = await rs2.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 10,
      timeoutMs: 10_000,
    });
    expect(recovered.segments).toHaveLength(1);
    expect(recovered.segments[0].content).toBe("recovered-after-short");
    await rs2.release();

    const fatalCases: Array<{
      label: string;
      job: NonNullable<MockWorkerBehavior["jobs"]>[number];
      expectedCode: string;
    }> = [
      {
        label: "segment_before_meta",
        job: {
          kind: "raw",
          lines: [JSON.stringify({ type: "segment", id: 1, start: 0, end: 1, text: "early" })],
        },
        expectedCode: "ASR_OUTPUT_INVALID",
      },
      {
        label: "duplicate_meta",
        job: {
          kind: "raw",
          lines: [
            JSON.stringify({ type: "meta", id: 1, language: "zh" }),
            JSON.stringify({ type: "meta", id: 1, language: "en" }),
          ],
        },
        expectedCode: "ASR_OUTPUT_INVALID",
      },
      {
        label: "count_mismatch",
        job: {
          kind: "raw",
          lines: [
            JSON.stringify({ type: "meta", id: 1, language: "zh" }),
            JSON.stringify({
              type: "done",
              id: 1,
              count: 2,
              samples: 10 * WHISPER_SAMPLE_RATE,
              active_speech_seconds: null,
              limitations: [],
              infer_ms: 5,
            }),
          ],
        },
        expectedCode: "ASR_OUTPUT_INVALID",
      },
      {
        label: "limit_exceeded_non_recoverable",
        job: { kind: "error", code: "ASR_LIMIT_EXCEEDED", reason: "max_audio_limit" },
        expectedCode: "ASR_LIMIT_EXCEEDED",
      },
    ];
    expect(fatalCases).toHaveLength(4);
    for (const testCase of fatalCases) {
      const fatalWorker = trackWorker(
        new EphemeralAsrWorker({
          pythonLimitsPrefix: "",
          scriptBuilder: () => buildMockPythonWorker({ jobs: { 1: testCase.job } }),
        }),
      );
      const rf = await fatalWorker.reserve(spec);
      const fatalPid = fatalWorker.getActivePid()!;
      await expect(
        rf.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 }),
      ).rejects.toMatchObject({ code: testCase.expectedCode });
      expect(fatalWorker.getState()).toBe("stopped");
      expectPidDead(fatalPid);
      await rf.release();
    }

    const sherpaWorker = trackWorker(new EphemeralAsrWorker());
    await expect(
      sherpaWorker.reserve(makeSpec({ engine: "sherpa-onnx", computeType: undefined })),
    ).rejects.toMatchObject({ code: "ASR_NOT_READY" });
    expect(sherpaWorker.getState()).toBe("stopped");
  });

  it("strips credentials and per-process sample budgets from worker child env", () => {
    const env = buildWorkerRuntimeEnv({
      PATH: "/usr/bin",
      BILIBILI_SESSDATA: "secret-sess",
      BILIBILI_BILI_JCT: "secret-jct",
      OPENAI_API_KEY: "sk-secret",
      ASR_INPUT_SAMPLE_BUDGET: "16000",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HF_HUB_OFFLINE).toBe("1");
    expect(env.HF_HUB_DISABLE_TELEMETRY).toBe("1");
    expect(env.TRANSFORMERS_OFFLINE).toBe("1");
    expect(env.BILIBILI_SESSDATA).toBeUndefined();
    expect(env.BILIBILI_BILI_JCT).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ASR_INPUT_SAMPLE_BUDGET).toBeUndefined();
  });

  it("runs WHISPER_WORKER_SCRIPT end-to-end with biasing, VAD active speech budget, handle close, and #20/#21 edge-case fixes", async () => {
    const script =
      buildFakeWhisperPreamble({
        totalSeconds: 20,
        initialPtsSamples: 320,
        jitterSamples: [600, -400, 0],
        durationAfterVad: 6.5,
      }) + WHISPER_WORKER_SCRIPT;

    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => script,
        spawnFn(command, args, options) {
          const patched = [...(args ?? [])];
          patched[0] = "-IBS";
          return spawn(command, patched, options);
        },
      }),
    );
    const spec = makeSpec();

    const r1 = await worker.reserve(spec);
    expect(r1.modelReused).toBe(false);
    const pid = worker.getActivePid()!;
    await expect(
      r1.transcribe({
        audioPath: "fixture.m4a",
        durationSeconds: 20,
        maxAudioSeconds: 5,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    await r1.release();
    expect(worker.getState()).toBe("idle");

    const r2 = await worker.reserve(spec);
    expect(r2.modelReused).toBe(true);
    expect(worker.getActivePid()).toBe(pid);
    await expect(
      r2.transcribe({
        audioPath: "fixture.m4a",
        durationSeconds: 20,
        maxActiveSpeechSeconds: 5,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    await r2.release();
    expect(worker.getState()).toBe("idle");

    const r3 = await worker.reserve(spec);
    expect(r3.modelReused).toBe(true);
    const out3 = await r3.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 20,
      maxActiveSpeechSeconds: 10,
      biasingPrompt: "CTranslate2 PyAV",
      timeoutMs: 10_000,
    });
    expect(out3.language).toBe("zh");
    expect(out3.processedSeconds).toBe(20 - 320 / WHISPER_SAMPLE_RATE);
    expect(out3.activeSpeechSeconds).toBe(6.5);
    expect(out3.segments).toHaveLength(1);
    expect(out3.segments[0].content).toBe("inits=1|prompt=CTranslate2 PyAV|handles=0");
    await r3.release();

    const r4 = await worker.reserve(spec);
    expect(r4.modelReused).toBe(true);
    const out4 = await r4.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 20,
      range: { start_seconds: 8, end_seconds: 12 },
      timeoutMs: 10_000,
    });
    expect(out4.segments).toHaveLength(1);
    expect(out4.segments[0].content).toBe("inits=1|prompt=None|handles=0");
    expect(out4.segments[0].from).toBe(3.25);
    await r4.release();

    const r5 = await worker.reserve(spec);
    await expect(
      r5.transcribe({
        audioPath: "missing.m4a",
        durationSeconds: 20,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
    await r5.release();
    expect(worker.getState()).toBe("idle");
    expect(worker.getActivePid()).toBe(pid);

    const clampedWorker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () =>
          buildFakeWhisperPreamble({ totalSeconds: 10, outOfBoundsSegments: true }) +
          WHISPER_WORKER_SCRIPT,
        spawnFn(command, args, options) {
          const patched = [...(args ?? [])];
          patched[0] = "-IBS";
          return spawn(command, patched, options);
        },
      }),
    );
    const rc = await clampedWorker.reserve(spec);
    const clampedOut = await rc.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 10,
      timeoutMs: 10_000,
    });
    expect(clampedOut.segments).toEqual([
      { from: 0, to: 0.5, content: "clamped-low" },
      { from: 10, to: 10, content: "clamped-high" },
    ]);
    await rc.release();
  });

  it("preserves non-ASCII paths and Chinese biasing_prompt under python -I -X utf8 on Windows", async () => {
    const modelPath = "C:\\Users\\张三\\模型\\faster-whisper-small";
    const audioPath = "C:\\Users\\张三\\临时音频\\测试_片段.m4a";
    const biasingPrompt = "中文测试管理 PyTorch CUDA";
    const preamble =
      buildFakeWhisperPreamble({ totalSeconds: 10 }) +
      `
_orig_transcribe = _WhisperModel.transcribe
def _echo_unicode_transcribe(self, data, **kw):
    segs, info = _orig_transcribe(self, data, **kw)
    label = f"root={_fstate['model_root']}|audio={_fstate['last_audio_path']}|prompt={kw.get('initial_prompt')}"
    return [_NS(text=label, start=0.25, end=2.0)], info
_WhisperModel.transcribe = _echo_unicode_transcribe
`;
    const capturedArgvs: string[][] = [];
    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => preamble + WHISPER_WORKER_SCRIPT,
        spawnFn(command, args, options) {
          capturedArgvs.push([command, ...(args ?? [])]);
          return spawn(command, args ?? [], options);
        },
      }),
    );

    const res = await worker.reserve(makeSpec({ modelPath }));
    expect(capturedArgvs).toHaveLength(1);
    expect(capturedArgvs[0].slice(1, 5)).toEqual(["-I", "-X", "utf8", "-c"]);
    const out = await res.transcribe({
      audioPath,
      durationSeconds: 10,
      biasingPrompt,
      timeoutMs: 10_000,
    });
    expect(out.segments).toHaveLength(1);
    expect(out.segments[0].content).toBe(`root=${modelPath}|audio=${audioPath}|prompt=${biasingPrompt}`);
    await res.release();
  });

  it("pauses Python idle watchdog while warm-reserved across delays exceeding idleTtlMs + 5s", async () => {
    const script =
      buildFakeWhisperPreamble({ totalSeconds: 10 }) + WHISPER_WORKER_SCRIPT;
    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 50,
        startupTimeoutMs: 10_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => script,
        spawnFn(command, args, options) {
          const patched = [...(args ?? [])];
          patched[0] = "-IBS";
          return spawn(command, patched, options);
        },
      }),
    );
    const spec = makeSpec();

    const r1 = await worker.reserve(spec);
    const pid = worker.getActivePid()!;
    await r1.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await r1.release();
    expect(worker.getState()).toBe("idle");

    const r2 = await worker.reserve(spec);
    expect(r2.modelReused).toBe(true);
    expect(worker.getActivePid()).toBe(pid);

    await new Promise((resolve) => setTimeout(resolve, 5_300));
    expect(worker.getState()).toBe("reserved");
    expect(isPidAlive(pid)).toBe(true);

    const out2 = await r2.transcribe({
      audioPath: "fixture.m4a",
      durationSeconds: 10,
      timeoutMs: 10_000,
    });
    expect(out2.diagnostics.modelReused).toBe(true);
    expect(worker.getActivePid()).toBe(pid);
    await r2.release();
  }, 15_000);

  it("drains closingProcs before spawning replacement, destroys stdin on kill, recovers from sync spawn throw, and rejects trailing partial UTF-8 bytes", async () => {
    const spec = makeSpec();
    const spawnedChildren: ChildProcess[] = [];
    let firstPid: number | undefined;
    let firstAliveDuringSecondSpawn: boolean | undefined;

    const drainWorker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 80,
        startupTimeoutMs: 10_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => `
import json, sys, time

init = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
print(json.dumps({"type": "ready", "engine": init["engine"], "load_ms": 5}), flush=True)
while True:
    raw = sys.stdin.buffer.readline()
    if not raw:
        time.sleep(5)
        continue
    msg = json.loads(raw.decode("utf-8"))
    if msg["type"] == "shutdown":
        time.sleep(5)
        continue
    if msg["type"] in ("reserve", "release"):
        continue
    req_id = msg["id"]
    print(json.dumps({"type": "meta", "id": req_id, "language": "zh"}), flush=True)
    print(json.dumps({"type": "segment", "id": req_id, "start": 0.5, "end": 1.5, "text": "ok"}), flush=True)
    print(json.dumps({"type": "done", "id": req_id, "count": 1, "samples": 160000, "active_speech_seconds": None, "limitations": [], "infer_ms": 1}), flush=True)
`,
        spawnFn(command, args, options) {
          if (spawnedChildren.length === 1 && firstPid !== undefined) {
            firstAliveDuringSecondSpawn = isPidAlive(firstPid);
          }
          const child = spawn(command, args ?? [], options);
          spawnedChildren.push(child);
          return child;
        },
      }),
    );

    const r1 = await drainWorker.reserve(spec);
    firstPid = drainWorker.getActivePid()!;
    await r1.transcribe({ audioPath: "fixture.m4a", durationSeconds: 10, timeoutMs: 10_000 });
    await r1.release();

    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(drainWorker.getState()).toBe("stopped");
    expect(isPidAlive(firstPid)).toBe(true);

    const r2 = await drainWorker.reserve(spec);
    const secondPid = drainWorker.getActivePid()!;
    expect(firstAliveDuringSecondSpawn).toBe(false);
    expect(secondPid).not.toBe(firstPid);
    expectPidDead(firstPid);
    expect(spawnedChildren[0].stdin?.destroyed).toBe(true);

    const thirdChildBefore = spawnedChildren.length;
    void drainWorker.invalidate("credential_reload");
    const r3 = await drainWorker.reserve(spec);
    expect(spawnedChildren.length).toBe(thirdChildBefore + 1);
    expectPidDead(secondPid);
    expect(spawnedChildren[1].stdin?.destroyed).toBe(true);
    await r3.release();
    await drainWorker.dispose();

    let throwOnce = true;
    const syncThrowWorker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildMockPythonWorker(),
        spawnFn(command, args, options) {
          if (throwOnce) {
            throwOnce = false;
            throw new Error("synthetic synchronous spawn failure");
          }
          return spawn(command, args ?? [], options);
        },
      }),
    );
    await expect(syncThrowWorker.reserve(spec)).rejects.toMatchObject({
      code: "ASR_TRANSCRIPTION_FAILED",
    });
    expect(syncThrowWorker.getState()).toBe("stopped");
    const recoveredRes = await syncThrowWorker.reserve(spec);
    expect(recoveredRes.modelReused).toBe(false);
    await recoveredRes.release();

    const trailingUtf8Worker = trackWorker(
      new EphemeralAsrWorker({
        pythonLimitsPrefix: "",
        scriptBuilder: () => `
import json, sys, time
init = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
sys.stdout.buffer.write((json.dumps({"type": "ready", "engine": init["engine"], "load_ms": 1}) + "\\n").encode("utf-8") + b"\\xc3")
sys.stdout.buffer.flush()
time.sleep(5)
`,
      }),
    );
    await expect(trailingUtf8Worker.reserve(spec)).rejects.toMatchObject({
      code: "ASR_OUTPUT_INVALID",
    });
    expect(trailingUtf8Worker.getState()).toBe("stopped");
  });

  it("exports WHISPER_WORKER_SCRIPT with keyframe seek, Silero VAD, stdin EOF exit, and jitter constants", () => {
    expect(WHISPER_WORKER_SCRIPT).toContain("backward=True");
    expect(WHISPER_WORKER_SCRIPT).toContain("vad_filter=True");
    expect(WHISPER_WORKER_SCRIPT).toContain("get_speech_timestamps");
    expect(WHISPER_WORKER_SCRIPT).toContain("os._exit(0)");
    expect(WHISPER_WORKER_SCRIPT).toContain("initial_prompt");
    expect(WHISPER_WORKER_SCRIPT).toContain(String(SEEK_PREROLL_SECONDS));
    expect(WHISPER_WORKER_SCRIPT).toContain(String(MAX_PTS_JITTER_SAMPLES));
  });

  it("enforces Silero VAD active speech budget before Whisper inference, emits empty_speech without hallucination, and flags repetition_loop without mutating cues", async () => {
    const vadPreamble =
      buildFakeWhisperPreamble({ totalSeconds: 20 }) +
      `
_vad_state = {"transcribe_calls": 0, "mode": "silent"}
class _VadOptions:
    def __init__(self, min_silence_duration_ms=500):
        assert min_silence_duration_ms == 500
        self.min_silence_duration_ms = min_silence_duration_ms

def _get_speech_timestamps(audio, vad_options=None, min_silence_duration_ms=None):
    assert vad_options is not None or min_silence_duration_ms == 500
    path = _fstate.get("last_audio_path", "")
    if path == "silent.m4a":
        return []
    if path == "heavy.m4a":
        return [{"start": 0, "end": 12 * ${WHISPER_SAMPLE_RATE}}]
    return [{"start": 16000, "end": 4 * ${WHISPER_SAMPLE_RATE}}, {"start": 8 * ${WHISPER_SAMPLE_RATE}, "end": 10 * ${WHISPER_SAMPLE_RATE}}]

_sys.modules["faster_whisper.vad"] = _NS(
    get_speech_timestamps=_get_speech_timestamps,
    VadOptions=_VadOptions,
)

def _counting_transcribe(self, data, **kw):
    _vad_state["transcribe_calls"] += 1
    path = _fstate.get("last_audio_path", "")
    if path == "loop.m4a":
        segs = [
            _NS(text="请点赞投币", start=0.0, end=1.0),
            _NS(text="请点赞投币", start=1.0, end=2.0),
            _NS(text="请点赞投币", start=2.0, end=3.0),
            _NS(text="请点赞投币", start=3.0, end=4.0),
        ]
        return segs, _NS(language="zh")
    return [_NS(text=f"calls={_vad_state['transcribe_calls']}|prompt={kw.get('initial_prompt')}", start=0.25, end=2.0)], _NS(language="zh")

_WhisperModel.transcribe = _counting_transcribe
`;

    const worker = trackWorker(
      new EphemeralAsrWorker({
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => vadPreamble + WHISPER_WORKER_SCRIPT,
        spawnFn(command, args, options) {
          const patched = [...(args ?? [])];
          patched[0] = "-IBS";
          return spawn(command, patched, options);
        },
      }),
    );
    const spec = makeSpec();

    const r1 = await worker.reserve(spec);
    const pid = worker.getActivePid()!;
    const silentOut = await r1.transcribe({
      audioPath: "silent.m4a",
      durationSeconds: 20,
      maxActiveSpeechSeconds: 10,
      timeoutMs: 10_000,
    });
    expect(silentOut.segments).toEqual([]);
    expect(silentOut.language).toBeUndefined();
    expect(silentOut.activeSpeechSeconds).toBe(0);
    expect(silentOut.limitations).toEqual(["empty_speech"]);
    await r1.release();
    expect(worker.getState()).toBe("idle");
    expect(worker.getActivePid()).toBe(pid);

    const r2 = await worker.reserve(spec);
    expect(r2.modelReused).toBe(true);
    await expect(
      r2.transcribe({
        audioPath: "heavy.m4a",
        durationSeconds: 20,
        maxActiveSpeechSeconds: 10,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    await r2.release();
    expect(worker.getState()).toBe("idle");
    expect(worker.getActivePid()).toBe(pid);

    const r3 = await worker.reserve(spec);
    expect(r3.modelReused).toBe(true);
    const normalOut = await r3.transcribe({
      audioPath: "sparse.m4a",
      durationSeconds: 20,
      maxActiveSpeechSeconds: 10,
      biasingPrompt: "Silero VAD",
      timeoutMs: 10_000,
    });
    expect(normalOut.activeSpeechSeconds).toBe(5);
    expect(normalOut.limitations).toBeUndefined();
    expect(normalOut.segments).toEqual([
      { from: 0.25, to: 2, content: "calls=1|prompt=Silero VAD" },
    ]);
    await r3.release();

    const r4 = await worker.reserve(spec);
    expect(r4.modelReused).toBe(true);
    const loopOut = await r4.transcribe({
      audioPath: "loop.m4a",
      durationSeconds: 20,
      timeoutMs: 10_000,
    });
    expect(loopOut.limitations).toEqual(["repetition_loop"]);
    expect(loopOut.segments).toEqual([
      { from: 0, to: 1, content: "请点赞投币" },
      { from: 1, to: 2, content: "请点赞投币" },
      { from: 2, to: 3, content: "请点赞投币" },
      { from: 3, to: 4, content: "请点赞投币" },
    ]);
    await r4.release();
  });
});

describe("Worker NDJSON frame validation property tests", () => {
  const fcOptions = { numRuns: 80, seed: 2026_1225 };
  const alnum = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];
  const word = (minLength: number, maxLength: number) =>
    fc.string({ unit: fc.constantFrom(...alnum), minLength, maxLength });
  const snake = (minLength: number, maxLength: number) =>
    fc
      .tuple(
        fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"),
        fc.string({ unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_"), minLength: minLength - 1, maxLength: maxLength - 1 }),
      )
      .map(([head, tail]) => head + tail);

  it("accepts valid ready/meta/segment/done/error frames and rejects extra keys, wrong ids, and malformed shapes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"faster-whisper" | "sherpa-onnx">("faster-whisper", "sherpa-onnx"),
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 60_000 }),
        word(1, 40),
        snake(3, 24),
        (engine, reqId, timingMs, text, reason) => {
          const ready = parseWorkerReadyFrame(
            JSON.stringify({ type: "ready", engine, load_ms: timingMs }),
            engine,
          );
          expect(ready).toEqual({ type: "ready", engine, load_ms: timingMs });
          expect(() =>
            parseWorkerReadyFrame(
              JSON.stringify({ type: "ready", engine, load_ms: timingMs, extra: 1 }),
              engine,
            ),
          ).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
          expect(() =>
            parseWorkerReadyFrame(
              JSON.stringify({
                type: "ready",
                engine: engine === "faster-whisper" ? "sherpa-onnx" : "faster-whisper",
                load_ms: timingMs,
              }),
              engine,
            ),
          ).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));

          const meta = parseWorkerResponseFrame(
            JSON.stringify({ type: "meta", id: reqId, language: "zh" }),
            reqId,
          );
          expect(meta).toEqual({ type: "meta", id: reqId, language: "zh" });

          const seg = parseWorkerResponseFrame(
            JSON.stringify({ type: "segment", id: reqId, start: 1.5, end: 3.25, text }),
            reqId,
          );
          expect(seg).toEqual({ type: "segment", id: reqId, start: 1.5, end: 3.25, text });

          const done = parseWorkerResponseFrame(
            JSON.stringify({
              type: "done",
              id: reqId,
              count: 1,
              samples: 16_000,
              active_speech_seconds: 1.25,
              limitations: ["empty_speech"],
              infer_ms: timingMs,
            }),
            reqId,
          );
          expect(done.type).toBe("done");

          const wrongIds = [reqId + 1, 0, -1, reqId + 0.5];
          expect(wrongIds).toHaveLength(4);
          for (const badId of wrongIds) {
            expect(() =>
              parseWorkerResponseFrame(JSON.stringify({ type: "meta", id: badId, language: "zh" }), reqId),
            ).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
          }

          const extraKeyFrames = [
            `{"type":"meta","id":${reqId},"language":"zh","extra":true}`,
            `{"type":"meta","id":${reqId},"language":"zh","__proto__":{}}`,
            `{"type":"segment","id":${reqId},"start":1,"end":2,"text":"ok","constructor":{}}`,
            `{"type":"done","id":${reqId},"count":0,"samples":0,"active_speech_seconds":null,"limitations":[],"infer_ms":1,"extra":0}`,
            `{"type":"error","id":${reqId},"code":"ASR_BUDGET_EXCEEDED","reason":"${reason}","extra":1}`,
          ];
          expect(extraKeyFrames).toHaveLength(5);
          for (const raw of extraKeyFrames) {
            expect(() => parseWorkerResponseFrame(raw, reqId)).toThrow(
              expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }),
            );
          }

          expect(() =>
            parseWorkerResponseFrame(
              JSON.stringify({ type: "segment", id: reqId, start: 5, end: 4, text }),
              reqId,
            ),
          ).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));

          expect(() =>
            parseWorkerResponseFrame(
              JSON.stringify({
                type: "done",
                id: reqId,
                count: 0,
                samples: 16_000,
                active_speech_seconds: null,
                limitations: ["empty_speech", "empty_speech"],
                infer_ms: 1,
              }),
              reqId,
            ),
          ).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
        },
      ),
      fcOptions,
    );
  });

  it("rejects path-leaking or secret-bearing error/language frames and maps allowlisted error codes without echoing raw text", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.constantFrom(...WORKER_ERROR_CODES),
        word(6, 20),
        snake(4, 24),
        (reqId, code, secret, validReason) => {
          const validErr = parseWorkerResponseFrame(
            JSON.stringify({ type: "error", id: reqId, code, reason: validReason }),
            reqId,
          );
          expect(validErr.type).toBe("error");
          if (validErr.type === "error") {
            const mapped = mapWorkerErrorFrame(validErr);
            expect(mapped.error.code).toBe(code);
            expect(mapped.recoverable).toBe(
              code === "ASR_AUDIO_UNAVAILABLE" || code === "ASR_BUDGET_EXCEEDED",
            );
            expect(mapped.error.message).not.toContain(validReason);
          }

          const leakingReasons = [
            `C:\\Users\\${secret}\\audio.m4a`,
            `/home/${secret}/model.bin`,
            `SESSDATA=${secret}`,
            `Bearer ${secret}`,
            `err ${secret}`,
          ];
          expect(leakingReasons).toHaveLength(5);
          for (const badReason of leakingReasons) {
            let caught: unknown;
            try {
              parseWorkerResponseFrame(
                JSON.stringify({ type: "error", id: reqId, code, reason: badReason }),
                reqId,
              );
            } catch (error) {
              caught = error;
            }
            expect(caught).toBeInstanceOf(AsrError);
            if (caught instanceof AsrError) {
              expect(caught.code).toBe("ASR_OUTPUT_INVALID");
              expect(caught.message).not.toContain(secret);
            }
          }

          let langCaught: unknown;
          try {
            parseWorkerResponseFrame(
              JSON.stringify({ type: "meta", id: reqId, language: `/Users/${secret}/zh` }),
              reqId,
            );
          } catch (error) {
            langCaught = error;
          }
          expect(langCaught).toBeInstanceOf(AsrError);
          if (langCaught instanceof AsrError) {
            expect(langCaught.code).toBe("ASR_OUTPUT_INVALID");
            expect(langCaught.message).not.toContain(secret);
          }
        },
      ),
      fcOptions,
    );
  });

  it("rejects arbitrary non-object or malformed strings as ASR_OUTPUT_INVALID", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 120 }), (raw) => {
        const trimmed = raw.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          return;
        }
        expect(() => parseWorkerReadyFrame(raw)).toThrow(
          expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }),
        );
        expect(() => parseWorkerResponseFrame(raw, 1)).toThrow(
          expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }),
        );
      }),
      fcOptions,
    );
  });
});
