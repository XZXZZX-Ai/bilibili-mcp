import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import type { ProgressNotification } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaybackAudioCandidate } from "../src/bilibili/playback.js";
import type { AsrProgressEvent } from "../src/asr/progress.js";
import type { AsrProvider } from "../src/asr/provider.js";
import { WHISPER_SAMPLE_RATE } from "../src/asr/whisper.js";
import { AsrError } from "../src/utils/errors.js";

const python = process.platform === "win32" ? "python" : "python3";
const pythonProbe = spawnSync(
  python,
  ["-IBS", "-c", "import json, os, queue, sys, threading, time"],
  {
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      WINDIR: process.env.WINDIR,
    },
    timeout: 5_000,
    windowsHide: true,
  },
);
const hasPython = pythonProbe.status === 0;

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bili-overlap-int-"));
const stageBaseDir = path.join(testRoot, "stage-root");
const fakeVenv = path.join(testRoot, "venv");
const fakeModel = path.join(testRoot, "model");
const fakeStateFile = path.join(testRoot, "state.json");

const mockGetPlaybackAudioSet = vi.fn();
const mockMediaFetch = vi.fn();
const mockSubtitleTracks = vi.hoisted(() => ({
  duration: 120,
}));

vi.mock("../src/bilibili/client.js", () => ({
  resolvePartCid: async () => ({
    cid: 42,
    videoData: { cid: 42, title: "Integration Video", desc: "desc", duration: mockSubtitleTracks.duration },
    pages: [{ page: 1, cid: 42, duration: mockSubtitleTracks.duration, title: "Part 1" }],
  }),
  matchPartIdentity: () => ({ page: 1, title: "Part 1" }),
  getVideoSubtitle: vi.fn(async () => ({ subtitle: { subtitles: [] } })),
  getSubtitleContent: vi.fn(async () => ({ body: [] })),
  checkLoginStatus: async () => ({ isLogin: true }),
}));

vi.mock("../src/bilibili/playback.js", async (original) => ({
  ...(await original<typeof import("../src/bilibili/playback.js")>()),
  getPlaybackAudioSet: (...args: unknown[]) => mockGetPlaybackAudioSet(...args),
}));

vi.mock("../src/security/pinned-https.js", async (original) => ({
  ...(await original<typeof import("../src/security/pinned-https.js")>()),
  pinnedHttpsFetch: (...args: unknown[]) => mockMediaFetch(...args),
}));

const providerOverride = vi.hoisted(() => ({ current: undefined as AsrProvider | undefined }));
vi.mock("../src/asr/provider.js", async (original) => {
  const actual = await original<typeof import("../src/asr/provider.js")>();
  return {
    ...actual,
    readAsrProvider: (...args: Parameters<typeof actual.readAsrProvider>) =>
      providerOverride.current ?? actual.readAsrProvider(...args),
  };
});

interface PythonMockOptions {
  pidFile?: string;
  warmupStartedFile?: string;
  waitForReadyReleaseFile?: string;
  transcribeStartedFile?: string;
  waitForTranscribeReleaseFile?: string;
  exitBeforeReadyCode?: number;
  readyDelayMs?: number;
  transcribeDelayMs?: number;
}

function buildRealPythonWorkerScript(opts: PythonMockOptions = {}): string {
  const cfg = JSON.stringify(opts);
  return `
import json, os, queue, sys, threading, time

cfg = json.loads(${JSON.stringify(cfg)})
cmd_q = queue.Queue()

def _watch_stdin():
    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                os._exit(0)
            cmd_q.put(line)
    except BaseException:
        os._exit(0)

threading.Thread(target=_watch_stdin, daemon=True).start()

def emit(obj):
    print(json.dumps(obj, ensure_ascii=True), flush=True)

init = json.loads(cmd_q.get(timeout=15))
assert init["type"] == "init"

if cfg.get("pidFile"):
    with open(cfg["pidFile"], "w", encoding="utf-8") as fh:
        fh.write(str(os.getpid()))

if cfg.get("warmupStartedFile"):
    with open(cfg["warmupStartedFile"], "w", encoding="utf-8") as fh:
        fh.write(str(os.getpid()))

if cfg.get("exitBeforeReadyCode") is not None:
    sys.exit(int(cfg["exitBeforeReadyCode"]))

if cfg.get("waitForReadyReleaseFile"):
    deadline = time.monotonic() + 15.0
    while not os.path.exists(cfg["waitForReadyReleaseFile"]) and time.monotonic() < deadline:
        time.sleep(0.015)

if cfg.get("readyDelayMs"):
    time.sleep(cfg["readyDelayMs"] / 1000.0)

emit({"type": "ready", "engine": init["engine"], "load_ms": 19})

job_count = 0
while True:
    raw = cmd_q.get(timeout=30)
    msg = json.loads(raw)
    if msg["type"] == "shutdown":
        break
    if msg["type"] in ("reserve", "release"):
        continue
    assert msg["type"] == "transcribe"
    job_count += 1
    req_id = msg["id"]
    audio_path = msg["audio_path"]
    with open(audio_path, "rb") as af:
        audio_bytes = af.read()
    assert len(audio_bytes) > 0

    if cfg.get("transcribeStartedFile"):
        with open(cfg["transcribeStartedFile"], "w", encoding="utf-8") as fh:
            fh.write(f"{os.getpid()}|{audio_path}")

    if cfg.get("waitForTranscribeReleaseFile"):
        deadline = time.monotonic() + 15.0
        while not os.path.exists(cfg["waitForTranscribeReleaseFile"]) and time.monotonic() < deadline:
            time.sleep(0.015)

    if cfg.get("transcribeDelayMs"):
        time.sleep(cfg["transcribeDelayMs"] / 1000.0)

    first = int(msg["first_sample"])
    limit = msg["limit_sample"]
    samples = int(limit) - first if limit is not None else 120 * ${WHISPER_SAMPLE_RATE}
    min_start = first / ${WHISPER_SAMPLE_RATE}
    max_end = (first + samples) / ${WHISPER_SAMPLE_RATE}
    mid = (min_start + max_end) / 2.0
    start = max(min_start, mid - 1.0)
    end = min(max_end, start + 2.0)
    emit({"type": "meta", "id": req_id, "language": "zh"})
    emit({
        "type": "segment",
        "id": req_id,
        "start": start,
        "end": end,
        "text": f"pid={os.getpid()}|job={job_count}|bytes={len(audio_bytes)}",
    })
    emit({
        "type": "done",
        "id": req_id,
        "count": 1,
        "samples": samples,
        "active_speech_seconds": None,
        "limitations": [],
        "infer_ms": 12,
    })
`;
}

function makeReadyProvider(): AsrProvider {
  return {
    kind: "faster-whisper",
    paths: {
      root: testRoot,
      venv: fakeVenv,
      model: fakeModel,
      stateFile: fakeStateFile,
    },
    state: {
      kind: "ready",
      modelKey: "small",
      deviceReadiness: "ready",
      migrationStatus: "completed",
      executionProfile: { device: "cpu", computeType: "int8" },
    },
  };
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

async function waitForPidDead(pid: number, maxWaitMs = 2_500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    if (!isPidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

function listFiles(dir: string | undefined): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

const sampleCandidate: PlaybackAudioCandidate = {
  url: "https://upos-sz-mirrorcoso1.bilivideo.com/audio.m4s",
  mimeType: "audio/mp4",
  bandwidth: 64_000,
  representationId: 30216,
};

beforeAll(() => {
  vi.stubEnv("HOME", testRoot);
  vi.stubEnv("USERPROFILE", testRoot);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BILIBILI_")) vi.stubEnv(key, undefined);
  }
  fs.mkdirSync(stageBaseDir, { recursive: true });
  fs.mkdirSync(fakeModel, { recursive: true });
  const binDir = path.join(fakeVenv, process.platform === "win32" ? "Scripts" : "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, process.platform === "win32" ? "python.exe" : "python"), "");
});

afterEach(async () => {
  const { resetAsrSession } = await import("../src/asr/transcription.js");
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  const { credentialManager } = await import("../src/utils/credentials.js");
  await resetAsrSession();
  sessionTranscriptCache.clear();
  credentialManager.clearCredentials();
  providerOverride.current = undefined;
  mockSubtitleTracks.duration = 120;
  mockGetPlaybackAudioSet.mockReset();
  mockMediaFetch.mockReset();
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe.skipIf(!hasPython)("Wave 3 v2 Ticket 03 end-to-end integration", () => {
  it("(a) runs Range 1 cold -> cache subset omits model_reused -> Range 2 warm staging hit -> Whole-Part deletes staged audio", async () => {
    const { getVideoTranscriptData } = await import("../src/bilibili/subtitle.js");
    const { getAsrSessionStatus, resetAsrSession } = await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    let spawnCount = 0;
    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript(),
        spawnFn(_exe, args, options) {
          spawnCount += 1;
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    mockGetPlaybackAudioSet.mockResolvedValue({
      candidates: [sampleCandidate],
      durationSeconds: 120,
    });
    const audioPayload = Buffer.from("synthetic-m4a-audio-bytes-0123456789");
    mockMediaFetch.mockImplementation(async () => new Response(audioPayload, {
      status: 200,
      headers: { "content-type": "audio/mp4", "content-length": String(audioPayload.byteLength) },
    }));

    const range1 = await getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, true, 10, 20, undefined, undefined, undefined, true,
    );
    expect(range1.data_source).toBe("asr");
    expect(range1.asr).toMatchObject({
      provider: "faster-whisper",
      model: "small",
      device: "cpu",
      model_reused: false,
      coverage: { start_seconds: 10, end_seconds: 20 },
    });
    expect(spawnCount).toBe(1);
    expect(mockGetPlaybackAudioSet).toHaveBeenCalledTimes(1);
    expect(mockMediaFetch).toHaveBeenCalledTimes(1);

    const statusAfterRange1 = getAsrSessionStatus();
    expect(statusAfterRange1.workerState).toBe("idle");
    const pid1 = statusAfterRange1.workerPid;
    expect(pid1).toBeTypeOf("number");
    expect(statusAfterRange1.stagedKey).toMatchObject({ bvid: "BV1T6PQzQErF", cid: 42 });
    const stageDir = statusAfterRange1.stageDir;
    expect(stageDir).toBeDefined();
    const stagedFilesAfterRange1 = listFiles(stageDir);
    expect(stagedFilesAfterRange1).toHaveLength(1);
    expect(stagedFilesAfterRange1[0]).toMatch(/^slot-[0-9a-f-]{36}\.m4a$/);
    expect(stagedFilesAfterRange1[0]).not.toContain("BV1T6PQzQErF");

    const cachedSubset = await getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, true, 12, 18, undefined, undefined, undefined, true,
    );
    expect(cachedSubset.data_source).toBe("asr");
    expect(cachedSubset.asr).toBeDefined();
    expect("model_reused" in cachedSubset.asr!).toBe(false);
    expect(mockGetPlaybackAudioSet).toHaveBeenCalledTimes(1);
    expect(mockMediaFetch).toHaveBeenCalledTimes(1);

    const range2 = await getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, true, 30, 40, undefined, undefined, undefined, true,
    );
    expect(range2.data_source).toBe("asr");
    expect(range2.asr).toMatchObject({
      provider: "faster-whisper",
      model_reused: true,
      coverage: { start_seconds: 30, end_seconds: 40 },
    });
    expect(range2.transcript).toContain(`pid=${pid1}|job=2|bytes=${audioPayload.byteLength}`);
    expect(spawnCount).toBe(1);
    expect(mockGetPlaybackAudioSet).toHaveBeenCalledTimes(1);
    expect(mockMediaFetch).toHaveBeenCalledTimes(1);
    expect(listFiles(stageDir)).toHaveLength(1);

    const wholePart = await getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, false, undefined, undefined, undefined, undefined, undefined, true,
    );
    expect(wholePart.data_source).toBe("asr");
    expect(wholePart.asr).toMatchObject({
      provider: "faster-whisper",
      model_reused: true,
    });
    expect(wholePart.asr?.provider === "faster-whisper" ? wholePart.asr.coverage : undefined).toBeUndefined();
    expect(wholePart.transcript).toContain(`pid=${pid1}|job=3|bytes=${audioPayload.byteLength}`);
    expect(spawnCount).toBe(1);
    expect(mockGetPlaybackAudioSet).toHaveBeenCalledTimes(1);
    expect(mockMediaFetch).toHaveBeenCalledTimes(1);
    expect(getAsrSessionStatus().stagedKey).toBeUndefined();
    expect(listFiles(stageDir)).toHaveLength(0);

    const cachedWhole = await getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, false, undefined, undefined, undefined, undefined, undefined, true,
    );
    expect(cachedWhole.asr).toBeDefined();
    expect("model_reused" in cachedWhole.asr!).toBe(false);
  });

  it("(b) overlaps audio download with cold worker warmup concurrently and emits monotonic progress", async () => {
    const { resetAsrSession, transcribeVideoPart } = await import("../src/asr/transcription.js");
    const { createAsrProgressObserver } = await import("../src/server/asr-progress.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    const runDir = fs.mkdtempSync(path.join(testRoot, "barrier-"));
    const warmupStartedFile = path.join(runDir, "warmup-started");
    const releaseReadyFile = path.join(runDir, "release-ready");

    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({
          warmupStartedFile,
          waitForReadyReleaseFile: releaseReadyFile,
        }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    const rawEvents: AsrProgressEvent[] = [];
    const notifications: ProgressNotification[] = [];
    const mcpProgress = createAsrProgressObserver(
      "overlap-token",
      async (notification) => {
        notifications.push(notification);
      },
    );
    const observeProgress = (event: AsrProgressEvent) => {
      rawEvents.push(event);
      mcpProgress(event);
    };

    const downloadAudio = vi.fn(async (_candidates: PlaybackAudioCandidate[], destination: string) => {
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(warmupStartedFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(fs.existsSync(warmupStartedFile)).toBe(true);
      expect(rawEvents.some((event) => event.stage === "model_load")).toBe(false);
      observeProgress({ stage: "download", receivedBytes: 50, totalBytes: 100 });
      fs.writeFileSync(destination, Buffer.from("overlapped-audio-bytes"));
      observeProgress({ stage: "download", receivedBytes: 100, totalBytes: 100 });
      setTimeout(() => fs.writeFileSync(releaseReadyFile, "go"), 60);
    });

    const result = await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 5, end_seconds: 15 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio,
      },
      undefined,
      observeProgress,
    );

    expect(result).not.toBeNull();
    expect(result?.asr).toMatchObject({ provider: "faster-whisper", model_reused: false });
    expect(downloadAudio).toHaveBeenCalledOnce();

    const stages = rawEvents.map((event) => event.stage);
    const lastDownloadIdx = stages.lastIndexOf("download");
    const firstModelLoadIdx = stages.indexOf("model_load");
    const firstTranscribingIdx = stages.indexOf("transcribing");
    const completeIdx = stages.indexOf("complete");
    expect(lastDownloadIdx).toBeGreaterThanOrEqual(0);
    expect(firstModelLoadIdx).toBeGreaterThan(lastDownloadIdx);
    expect(firstTranscribingIdx).toBeGreaterThan(firstModelLoadIdx);
    expect(completeIdx).toBeGreaterThan(firstTranscribingIdx);

    expect(notifications.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < notifications.length; i += 1) {
      expect(notifications[i].params.progress).toBeGreaterThan(
        notifications[i - 1].params.progress,
      );
    }
    expect(notifications.at(-1)?.params.progress).toBe(100);
  });

  it("(c) keeps coalesced flight alive on 1-of-2 cancel and aborts both download & worker warmup on 2-of-2 cancel", async () => {
    const { getVideoTranscriptData } = await import("../src/bilibili/subtitle.js");
    const { getAsrSessionStatus, resetAsrSession } = await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;
    mockGetPlaybackAudioSet.mockResolvedValue({
      candidates: [sampleCandidate],
      durationSeconds: 120,
    });

    const run1Dir = fs.mkdtempSync(path.join(testRoot, "coalesce-1of2-"));
    const pidFile1 = path.join(run1Dir, "worker.pid");
    const releaseReady1 = path.join(run1Dir, "release-ready");

    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({
          pidFile: pidFile1,
          waitForReadyReleaseFile: releaseReady1,
        }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    let releaseDownload1!: () => void;
    const downloadGate1 = new Promise<void>((resolve) => {
      releaseDownload1 = resolve;
    });
    let download1Started = false;
    mockMediaFetch.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
      download1Started = true;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        void downloadGate1.then(() => {
          init?.signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return new Response(Buffer.from("coalesced-audio-1"), {
        status: 200,
        headers: { "content-type": "audio/mp4" },
      });
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const call1 = getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, true, 10, 20, undefined, undefined, undefined, true, c1.signal,
    );
    const call2 = getVideoTranscriptData(
      "BV1T6PQzQErF", undefined, false, 1, true, 10, 20, undefined, undefined, undefined, true, c2.signal,
    );

    await vi.waitFor(() => {
      expect(download1Started).toBe(true);
      expect(fs.existsSync(pidFile1)).toBe(true);
    }, { timeout: 5_000 });
    const pid1 = Number(fs.readFileSync(pidFile1, "utf8").trim());
    expect(isPidAlive(pid1)).toBe(true);

    c1.abort();
    await expect(call1).rejects.toMatchObject({ name: "AbortError" });
    expect(isPidAlive(pid1)).toBe(true);

    releaseDownload1();
    fs.writeFileSync(releaseReady1, "go");
    const result2 = await call2;
    expect(result2.data_source).toBe("asr");
    expect(result2.asr).toMatchObject({ provider: "faster-whisper", model_reused: false });

    await resetAsrSession();

    const run2Dir = fs.mkdtempSync(path.join(testRoot, "coalesce-2of2-"));
    const pidFile2 = path.join(run2Dir, "worker.pid");
    const releaseReady2 = path.join(run2Dir, "never-released");

    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({
          pidFile: pidFile2,
          waitForReadyReleaseFile: releaseReady2,
        }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    let download2Signal: AbortSignal | undefined;
    mockMediaFetch.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
      download2Signal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    });

    const createdRequestDirs: string[] = [];
    const realMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
    const mkdtempSpy = vi.spyOn(fs.promises, "mkdtemp").mockImplementation(async (prefix, options) => {
      const dir = await realMkdtemp(prefix, options as Parameters<typeof fs.promises.mkdtemp>[1]);
      if (typeof dir === "string" && path.basename(dir).startsWith("bilibili-mcp-asr-")) {
        createdRequestDirs.push(dir);
      }
      return dir;
    });
    try {
      const a1 = new AbortController();
      const a2 = new AbortController();
      const flight1 = getVideoTranscriptData(
        "BV1T6PQzQErF", undefined, false, 1, true, 50, 60, undefined, undefined, undefined, true, a1.signal,
      );
      const flight2 = getVideoTranscriptData(
        "BV1T6PQzQErF", undefined, false, 1, true, 50, 60, undefined, undefined, undefined, true, a2.signal,
      );

      await vi.waitFor(() => {
        expect(download2Signal).toBeDefined();
        expect(fs.existsSync(pidFile2)).toBe(true);
      }, { timeout: 5_000 });
      const pid2 = Number(fs.readFileSync(pidFile2, "utf8").trim());
      expect(isPidAlive(pid2)).toBe(true);
      expect(createdRequestDirs).toHaveLength(1);
      expect(fs.existsSync(createdRequestDirs[0])).toBe(true);

      a1.abort();
      await expect(flight1).rejects.toMatchObject({ name: "AbortError" });
      expect(download2Signal?.aborted).toBe(false);
      expect(isPidAlive(pid2)).toBe(true);

      a2.abort();
      await expect(flight2).rejects.toMatchObject({ name: "AbortError" });
      expect(download2Signal?.aborted).toBe(true);
      await waitForPidDead(pid2);
      await vi.waitFor(() => {
        expect(getAsrSessionStatus().activeTranscriptions).toBe(0);
      }, { timeout: 3_000 });
      expect(fs.existsSync(createdRequestDirs[0])).toBe(false);
      const statusAfterDualAbort = getAsrSessionStatus();
      expect(statusAfterDualAbort.workerState).toBe("stopped");
      expect(statusAfterDualAbort.workerPid).toBeUndefined();
      expect(statusAfterDualAbort.stagedKey).toBeUndefined();
      expect(listFiles(statusAfterDualAbort.stageDir)).toHaveLength(0);
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it("(d) tears down speculative cold worker on download failure and aborts download on warmup failure", async () => {
    const { createAsrTempDir, getAsrSessionStatus, resetAsrSession, transcribeVideoPart } =
      await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    const run1Dir = fs.mkdtempSync(path.join(testRoot, "dl-fail-"));
    const pidFile1 = path.join(run1Dir, "worker.pid");

    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({ pidFile: pidFile1 }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    let capturedTempDir = "";
    await expect(transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 0, end_seconds: 10 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        createTempDir: async (prefix) => {
          capturedTempDir = await createAsrTempDir(prefix);
          return capturedTempDir;
        },
        downloadAudio: async () => {
          await vi.waitFor(() => {
            expect(getAsrSessionStatus().workerState).toBe("reserved");
            expect(fs.existsSync(pidFile1)).toBe(true);
          }, { timeout: 5_000 });
          throw new AsrError("ASR_AUDIO_UNAVAILABLE", "simulated CDN failure", true);
        },
      },
    )).rejects.toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });

    const coldPid = Number(fs.readFileSync(pidFile1, "utf8").trim());
    await waitForPidDead(coldPid);
    expect(getAsrSessionStatus().workerState).toBe("stopped");
    expect(getAsrSessionStatus().workerPid).toBeUndefined();
    expect(fs.existsSync(capturedTempDir)).toBe(false);
    expect(listFiles(getAsrSessionStatus().stageDir)).toHaveLength(0);

    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({ exitBeforeReadyCode: 3 }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    let downloadAborted = false;
    await expect(transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 0, end_seconds: 10 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio: async (_candidates, _destination, signal) => {
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              downloadAborted = true;
              reject(new DOMException("aborted", "AbortError"));
              return;
            }
            signal?.addEventListener("abort", () => {
              downloadAborted = true;
              reject(new DOMException("aborted", "AbortError"));
            }, { once: true });
          });
        },
      },
    )).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
    expect(downloadAborted).toBe(true);
    expect(getAsrSessionStatus().workerState).toBe("stopped");
    expect(listFiles(getAsrSessionStatus().stageDir)).toHaveLength(0);
  });

  it("(e) kills warm worker and deletes staged audio on credential reload, and tears down local worker on switch to loopback service", async () => {
    const { disposeAsrSessionSync, getAsrSessionStatus, resetAsrSession, transcribeVideoPart } =
      await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    const observedScopes: string[] = [];
    const unsubscribe = credentialManager.onScopeChange((scope) => {
      observedScopes.push(`${scope.fingerprint}#${scope.revision}`);
    });

    try {
      await resetAsrSession({
        worker: {
          idleTtlMs: 30_000,
          pythonLimitsPrefix: "",
          scriptBuilder: () => buildRealPythonWorkerScript(),
          spawnFn(_exe, args, options) {
            return spawn(python, args ?? [], options);
          },
        },
        staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
      });

      const downloadAudio = vi.fn(async (_candidates: PlaybackAudioCandidate[], destination: string) => {
        fs.writeFileSync(destination, Buffer.from("cred-reload-audio-bytes"));
      });

      const first = await transcribeVideoPart(
        { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 1, end_seconds: 10 } },
        {
          provider,
          getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
          downloadAudio,
        },
      );
      expect(first?.asr).toMatchObject({ provider: "faster-whisper", model_reused: false });

      const beforeReload = getAsrSessionStatus();
      const pidBefore = beforeReload.workerPid!;
      expect(pidBefore).toBeTypeOf("number");
      expect(isPidAlive(pidBefore)).toBe(true);
      expect(listFiles(beforeReload.stageDir)).toHaveLength(1);

      credentialManager.setCredentials({
        sessdata: "synthetic-sessdata-1",
        bili_jct: "synthetic-jct-1",
        dedeuserid: "10001",
        expiresAt: Date.now() + 60_000,
      });

      expect(observedScopes.length).toBeGreaterThanOrEqual(1);
      await waitForPidDead(pidBefore);
      await vi.waitFor(() => {
        expect(getAsrSessionStatus().workerState).toBe("stopped");
        expect(getAsrSessionStatus().stagedKey).toBeUndefined();
        expect(listFiles(beforeReload.stageDir)).toHaveLength(0);
      });

      const second = await transcribeVideoPart(
        { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 15, end_seconds: 25 } },
        {
          provider,
          getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
          downloadAudio,
        },
      );
      expect(second?.asr).toMatchObject({ provider: "faster-whisper", model_reused: false });
      expect(downloadAudio).toHaveBeenCalledTimes(2);
      const pidSecond = getAsrSessionStatus().workerPid!;
      expect(pidSecond).not.toBe(pidBefore);
      expect(isPidAlive(pidSecond)).toBe(true);

      const loopbackServer = createServer(async (req, res) => {
        for await (const chunk of req) {
          void chunk;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ segments: [{ start: 1, end: 3, text: "loopback-ok" }] }));
      });
      loopbackServer.listen(0, "127.0.0.1");
      await once(loopbackServer, "listening");
      const address = loopbackServer.address();
      if (!address || typeof address === "string") throw new Error("expected loopback port");

      try {
        const serviceProvider: AsrProvider = {
          kind: "service",
          endpoint: `http://127.0.0.1:${address.port}`,
          model: "local-loopback",
          format: "verbose_json",
          useKey: false,
        };
        providerOverride.current = serviceProvider;

        const loopbackResult = await transcribeVideoPart(
          { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120 },
          {
            provider: serviceProvider,
            getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
            downloadAudio,
          },
        );
        expect(loopbackResult).toMatchObject({
          segments: [{ from: 1, to: 3, content: "loopback-ok" }],
          asr: { provider: "local_service", ownership: "user", model: "local-loopback", timing: "speech_segment" },
        });
        await waitForPidDead(pidSecond);
        expect(getAsrSessionStatus().workerState).toBe("stopped");
        expect(listFiles(beforeReload.stageDir)).toHaveLength(0);
      } finally {
        loopbackServer.closeAllConnections();
        loopbackServer.close();
      }

      providerOverride.current = provider;
      await transcribeVideoPart(
        { bvid: "BV1T6PQzQErF", cid: 42, durationSeconds: 120, range: { start_seconds: 1, end_seconds: 5 } },
        {
          provider,
          getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
          downloadAudio,
        },
      );
      const beforeSyncDispose = getAsrSessionStatus();
      const pidThird = beforeSyncDispose.workerPid!;
      const dirThird = beforeSyncDispose.stageDir!;
      expect(isPidAlive(pidThird)).toBe(true);
      expect(fs.existsSync(dirThird)).toBe(true);

      disposeAsrSessionSync();
      await waitForPidDead(pidThird);
      expect(fs.existsSync(dirThird)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it("(f) skips cold worker on empty playback, evicts prior Part before download, never stages whole-Part, and aborts mid-overlap credential reload", async () => {
    const { getAsrSessionStatus, resetAsrSession, transcribeVideoPart } =
      await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    let spawnCount = 0;
    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript(),
        spawnFn(_exe, args, options) {
          spawnCount += 1;
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    const empty = await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 100, durationSeconds: 120, range: { start_seconds: 0, end_seconds: 10 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [], durationSeconds: 120 }),
      },
    );
    expect(empty).toBeNull();
    expect(spawnCount).toBe(0);
    expect(getAsrSessionStatus().workerState).toBe("stopped");

    const writeAudio = vi.fn(async (_candidates: PlaybackAudioCandidate[], destination: string) => {
      fs.writeFileSync(destination, Buffer.from("whole-part-bytes"));
    });
    const whole = await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 100, durationSeconds: 120 },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio: writeAudio,
      },
    );
    expect(whole?.asr).toMatchObject({ provider: "faster-whisper", model_reused: false });
    expect(getAsrSessionStatus().stagedKey).toBeUndefined();
    expect(listFiles(getAsrSessionStatus().stageDir)).toHaveLength(0);

    await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 101, durationSeconds: 120, range: { start_seconds: 5, end_seconds: 15 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio: writeAudio,
      },
    );
    const stageDir = getAsrSessionStatus().stageDir!;
    expect(listFiles(stageDir)).toHaveLength(1);
    expect(getAsrSessionStatus().stagedKey).toMatchObject({ cid: 101 });

    let filesDuringPartBDownload = -1;
    await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 102, durationSeconds: 120, range: { start_seconds: 5, end_seconds: 15 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio: async (_candidates, destination) => {
          filesDuringPartBDownload = listFiles(stageDir).length;
          fs.writeFileSync(destination, Buffer.from("part-b-bytes"));
        },
      },
    );
    expect(filesDuringPartBDownload).toBe(0);
    expect(listFiles(stageDir)).toHaveLength(1);
    expect(getAsrSessionStatus().stagedKey).toMatchObject({ cid: 102 });

    const runDir = fs.mkdtempSync(path.join(testRoot, "mid-overlap-reload-"));
    const pidFile = path.join(runDir, "worker.pid");
    const neverReleased = path.join(runDir, "never");
    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => buildRealPythonWorkerScript({
          pidFile,
          waitForReadyReleaseFile: neverReleased,
        }),
        spawnFn(_exe, args, options) {
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    let downloadAborted = false;
    const inflight = transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 103, durationSeconds: 120, range: { start_seconds: 0, end_seconds: 10 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio: async (_candidates, _destination, signal) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              downloadAborted = true;
              reject(new DOMException("aborted", "AbortError"));
            }, { once: true });
          });
        },
      },
    );

    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const midPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    credentialManager.setCredentials({
      sessdata: "synthetic-mid-overlap",
      bili_jct: "synthetic-jct",
      dedeuserid: "20002",
      expiresAt: Date.now() + 60_000,
    });

    await expect(inflight).rejects.toMatchObject({ name: "AbortError" });
    expect(downloadAborted).toBe(true);
    await waitForPidDead(midPid);
    expect(getAsrSessionStatus().workerState).toBe("stopped");
    expect(getAsrSessionStatus().activeTranscriptions).toBe(0);
    expect(listFiles(getAsrSessionStatus().stageDir)).toHaveLength(0);
  });

  it("(g) cleans staged audio and active request temp dirs on mid-lease disposeAsrSession / disposeAsrSessionSync", async () => {
    const {
      ASR_TEMP_PREFIX,
      createAsrTempDir,
      disposeAsrSession,
      disposeAsrSessionSync,
      getAsrSessionStatus,
      resetAsrSession,
      transcribeVideoPart,
    } = await import("../src/asr/transcription.js");
    const { credentialManager } = await import("../src/utils/credentials.js");
    vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);

    const provider = makeReadyProvider();
    providerOverride.current = provider;

    const runDir = fs.mkdtempSync(path.join(testRoot, "mid-lease-signal-"));
    const transcribeStartedFile = path.join(runDir, "transcribe-started");
    const neverReleased = path.join(runDir, "never-released");

    let jobIndex = 0;
    await resetAsrSession({
      worker: {
        idleTtlMs: 30_000,
        pythonLimitsPrefix: "",
        scriptBuilder: () => `
import json, os, queue, sys, threading, time

started_file = ${JSON.stringify(transcribeStartedFile)}
release_file = ${JSON.stringify(neverReleased)}
cmd_q = queue.Queue()

def _watch():
    try:
        while True:
            raw = sys.stdin.buffer.readline()
            if not raw:
                os._exit(0)
            cmd_q.put(raw.decode("utf-8"))
    except BaseException:
        os._exit(0)

threading.Thread(target=_watch, daemon=True).start()

def emit(obj):
    print(json.dumps(obj, ensure_ascii=True), flush=True)

init = json.loads(cmd_q.get(timeout=15))
emit({"type": "ready", "engine": init["engine"], "load_ms": 5})

job = 0
while True:
    msg = json.loads(cmd_q.get(timeout=30))
    if msg["type"] == "shutdown":
        break
    if msg["type"] in ("reserve", "release"):
        continue
    job += 1
    req_id = msg["id"]
    first = int(msg["first_sample"])
    limit = msg["limit_sample"]
    samples = int(limit) - first if limit is not None else 120 * ${WHISPER_SAMPLE_RATE}
    if job == 2:
        with open(started_file, "w", encoding="utf-8") as fh:
            fh.write(f"{os.getpid()}|{msg['audio_path']}")
        while not os.path.exists(release_file):
            time.sleep(0.02)
    emit({"type": "meta", "id": req_id, "language": "zh"})
    emit({"type": "segment", "id": req_id, "start": first / ${WHISPER_SAMPLE_RATE} + 5.0, "end": first / ${WHISPER_SAMPLE_RATE} + 6.0, "text": f"job-{job}"})
    emit({"type": "done", "id": req_id, "count": 1, "samples": samples, "active_speech_seconds": None, "limitations": [], "infer_ms": 5})
`,
        spawnFn(_exe, args, options) {
          jobIndex += 1;
          return spawn(python, args ?? [], options);
        },
      },
      staging: { baseTempDir: stageBaseDir, idleTtlMs: 60_000 },
    });

    const downloadAudio = vi.fn(async (_candidates: PlaybackAudioCandidate[], destination: string) => {
      fs.writeFileSync(destination, Buffer.from("mid-lease-staged-audio"));
    });

    await transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 201, durationSeconds: 120, range: { start_seconds: 5, end_seconds: 15 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio,
      },
    );
    expect(jobIndex).toBe(1);
    const stageDir = getAsrSessionStatus().stageDir!;
    expect(listFiles(stageDir)).toHaveLength(1);

    const orphanTempDir = await createAsrTempDir(ASR_TEMP_PREFIX);
    fs.writeFileSync(path.join(orphanTempDir, "audio.m4a"), Buffer.from("in-flight-temp-audio"));
    expect(fs.existsSync(orphanTempDir)).toBe(true);

    const range2Outcome = transcribeVideoPart(
      { bvid: "BV1T6PQzQErF", cid: 201, durationSeconds: 120, range: { start_seconds: 30, end_seconds: 40 } },
      {
        provider,
        getPlayback: async () => ({ candidates: [sampleCandidate], durationSeconds: 120 }),
        downloadAudio,
      },
    ).catch((error: unknown) => error);

    await vi.waitFor(() => expect(fs.existsSync(transcribeStartedFile)).toBe(true), { timeout: 5_000 });
    const [activePidText] = fs.readFileSync(transcribeStartedFile, "utf8").split("|");
    const activePid = Number(activePidText);
    expect(isPidAlive(activePid)).toBe(true);

    await disposeAsrSession();
    disposeAsrSessionSync();
    expect(await range2Outcome).toBeInstanceOf(Error);
    await waitForPidDead(activePid);
    expect(fs.existsSync(stageDir)).toBe(false);
    expect(fs.existsSync(orphanTempDir)).toBe(false);
    expect(getAsrSessionStatus().activeTranscriptions).toBe(0);
    expect(getAsrSessionStatus().workerState).toBe("stopped");
  });
});
