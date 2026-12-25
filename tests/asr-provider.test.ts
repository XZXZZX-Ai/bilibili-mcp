import fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { modelFixtureBody, modelFixtureManifest } from "./fixtures/asr-model.js";

vi.mock("../src/asr/model-manifest.js", async () => ({
  modelFileManifest: (await import("./fixtures/asr-model.js")).modelFixtureManifest,
}));

const { child, playback, media } = vi.hoisted(() => ({
  child: vi.fn(),
  playback: vi.fn(),
  media: vi.fn(),
}));

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: child,
}));
vi.mock("../src/bilibili/playback.js", async (original) => ({
  ...await original<typeof import("../src/bilibili/playback.js")>(),
  getPlaybackAudioSet: playback,
}));
vi.mock("../src/security/pinned-https.js", async (original) => ({
  ...await original<typeof import("../src/security/pinned-https.js")>(),
  pinnedHttpsFetch: media,
}));
const upstream = vi.hoisted(() => ({
  duration: 60,
  title: "Fixture",
  partTitle: "Fixture",
  viewPoints: [] as Array<{ content: string; from: number; to: number }>,
  tracks: [] as { lan: string; subtitle_url: string }[],
  content: vi.fn(),
  loggedIn: true,
}));
vi.mock("../src/bilibili/client.js", () => ({
  resolvePartCid: async () => ({
    cid: 7, videoData: { cid: 7, title: upstream.title, desc: "UNTRUSTED_DESCRIPTION_NEVER_BIAS", duration: upstream.duration },
    pages: [{ page: 1, cid: 7, duration: upstream.duration, title: upstream.partTitle }],
  }),
  matchPartIdentity: () => ({ page: 1, title: upstream.partTitle }),
  getVideoSubtitle: vi.fn(async () => ({ subtitle: { subtitles: upstream.tracks } })),
  getPlayerData: vi.fn(async () => ({ view_points: upstream.viewPoints })),
  getSubtitleContent: upstream.content,
  checkLoginStatus: async () => ({ isLogin: upstream.loggedIn }),
}));

vi.mock("../src/asr/installer.js", async (original) => ({
  ...await original<typeof import("../src/asr/installer.js")>(),
  runAsrPreflight: vi.fn(async () => ({ ok: false, reason: "fixture", suggestion: "fixture" })),
  verifyInstalledDeviceReadiness: vi.fn(async () => ({ executionProfile: { device: "cpu", computeType: "int8" } })),
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-provider-"));
const controlFile = path.join(home, "mock-worker-control.json");
const eventsFile = path.join(home, "mock-worker-events.jsonl");
const launched: string[] = [];
let command = "";
type WorkerMode = "ok" | "broken" | "exit2" | "hang";
let workerMode: WorkerMode = "ok";
let samplesOverride: number | null = null;
let activeSpeechOverride: number | null = null;
let limitationsOverride: string[] = [];
type Cue = [number, number, string];
const standard: Cue[] = [[2, 4, "中文 API"]];
let cues = standard;
let delay = 0;

interface MockWorkerInitEvent {
  kind: "init";
  engine: string;
  model_path: string;
  device: string;
  compute_type: string | null;
  idle_ttl_ms: number;
}

interface MockWorkerTranscribeEvent {
  kind: "transcribe";
  id: number;
  audio_path: string;
  first_sample: number;
  limit_sample: number | null;
  max_audio_samples: number | null;
  max_active_speech_samples: number | null;
  biasing_prompt: string | null;
}

type MockWorkerEvent = MockWorkerInitEvent | MockWorkerTranscribeEvent;

function syncWorkerControl() {
  fs.writeFileSync(
    controlFile,
    JSON.stringify({
      cues,
      delay,
      duration: upstream.duration,
      mode: workerMode,
      samplesOverride,
      activeSpeechOverride,
      limitationsOverride,
    }),
  );
}

function readWorkerEvents(): MockWorkerEvent[] {
  if (!fs.existsSync(eventsFile)) return [];
  const raw = fs.readFileSync(eventsFile, "utf8").trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as MockWorkerEvent);
}

function initEvents(): MockWorkerInitEvent[] {
  return readWorkerEvents().filter((event): event is MockWorkerInitEvent => event.kind === "init");
}

function transcribeEvents(): MockWorkerTranscribeEvent[] {
  return readWorkerEvents().filter((event): event is MockWorkerTranscribeEvent => event.kind === "transcribe");
}

const MOCK_WORKER_NODE_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");
const controlPath = process.argv[1];
const eventsPath = process.argv[2];
const readControl = () => JSON.parse(fs.readFileSync(controlPath, "utf8"));
const logEvent = (entry) => fs.appendFileSync(eventsPath, JSON.stringify(entry) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
let initialized = false;
rl.on("line", (raw) => {
  const msg = JSON.parse(raw);
  if (!initialized) {
    if (msg.type !== "init") process.exit(2);
    initialized = true;
    logEvent({ kind: "init", ...msg });
    process.stdout.write(JSON.stringify({ type: "ready", engine: msg.engine, load_ms: 5 }) + "\\n");
    return;
  }
  if (msg.type === "shutdown") {
    process.exit(0);
  }
  if (msg.type === "reserve" || msg.type === "release") {
    return;
  }
  if (msg.type !== "transcribe") {
    process.exit(2);
  }
  const ctrl = readControl();
  if (fs.statSync(msg.audio_path).size !== 2) {
    process.exit(3);
  }
  logEvent({ kind: "transcribe", ...msg });
  if (ctrl.mode === "broken") {
    process.stdout.write("broken\\n");
    return;
  }
  if (ctrl.mode === "exit2") {
    process.exit(2);
  }
  if (ctrl.mode === "hang") {
    setTimeout(() => process.exit(1), 3000);
    return;
  }
  const samples = ctrl.samplesOverride !== null
    ? ctrl.samplesOverride
    : (msg.limit_sample !== null ? msg.limit_sample - msg.first_sample : Math.round(ctrl.duration * 16000));
  const emitAll = () => {
    const rows = [
      { type: "meta", id: msg.id, language: "zh" },
      ...ctrl.cues.map(([start, end, text]) => ({ type: "segment", id: msg.id, start, end, text })),
      {
        type: "done",
        id: msg.id,
        count: ctrl.cues.length,
        samples,
        active_speech_seconds: ctrl.activeSpeechOverride,
        limitations: ctrl.limitationsOverride,
        infer_ms: 5,
      },
    ];
    process.stdout.write(rows.map((item) => JSON.stringify(item)).join("\\n") + "\\n");
  };
  if (ctrl.delay > 0) setTimeout(emitAll, ctrl.delay);
  else emitAll();
});
`;

function output(samples: number, rows = cues) {
  return [
    { type: "meta", language: "zh" },
    ...rows.map(([start, end, text]) => ({ type: "segment", start, end, text })),
    { type: "done", count: rows.length, samples },
  ].map(item => JSON.stringify(item)).join("\n") + "\n";
}

beforeAll(async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BILIBILI_")) vi.stubEnv(key, undefined);
  }
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const paths = deriveAsrPaths();
  expect(paths.root.startsWith(home + path.sep)).toBe(true);
  const bin = path.join(paths.venv, process.platform === "win32" ? "Scripts" : "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "python.exe" : "python"), "");
  fs.mkdirSync(paths.model);
  for (const name of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) {
    fs.writeFileSync(path.join(paths.model, name), "fixture");
  }
  syncWorkerControl();
  playback.mockResolvedValue({ candidates: [{
    url: "https://example.bilivideo.com/audio.m4s", mimeType: "audio/mp4", bandwidth: 64_000, representationId: 30216,
  }] });
  media.mockImplementation(async () => new Response(new Uint8Array([1, 2]), {
    headers: { "Content-Type": "audio/mp4" },
  }));
  child.mockImplementation((_exe, args, options) => {
    if (Array.isArray(args) && args.length === 5 && args[0] === "-I" && args[1] === "-X" && args[2] === "utf8" && args[3] === "-c") {
      syncWorkerControl();
      return spawn(process.execPath, ["-e", MOCK_WORKER_NODE_SCRIPT, controlFile, eventsFile], options);
    }
    launched.push(args[4]);
    expect(fs.statSync(args[4]).size).toBe(2);
    const samples = args.length === 9 ? Number(args[8]) - Number(args[7]) : Math.round(upstream.duration * 16000);
    const response = output(samples);
    const write = "setTimeout(() => process.stdout.write(" + JSON.stringify(response) + "), " + delay + ")";
    return spawn(process.execPath, ["-e", command || write], options);
  });
});

afterEach(async () => {
  const { disposeAsrSession } = await import("../src/asr/transcription.js");
  await disposeAsrSession();
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  fs.rmSync(deriveAsrPaths().root + ".policy.json", { force: true });
  const workerAudioPaths = transcribeEvents().map((event) => event.audio_path);
  fs.rmSync(eventsFile, { force: true });
  upstream.duration = 60;
  upstream.title = "Fixture";
  upstream.partTitle = "Fixture";
  upstream.viewPoints = [];
  upstream.loggedIn = true;
  upstream.tracks = [];
  upstream.content.mockReset();
  command = "";
  workerMode = "ok";
  samplesOverride = null;
  activeSpeechOverride = null;
  limitationsOverride = [];
  cues = standard;
  delay = 0;
  syncWorkerControl();
  const remaining = [...launched, ...workerAudioPaths].filter((file) => fs.existsSync(path.dirname(file)));
  launched.length = 0;
  vi.clearAllMocks();
  expect(remaining).toEqual([]);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function transcript(args: Record<string, unknown>, signal?: AbortSignal, name = "get_video_transcript") {
  syncWorkerControl();
  const { getMcpHandler } = await import("./helpers/mcp.js");
  const handle = getMcpHandler<unknown, {
    content: { text: string }[]; structuredContent?: unknown; isError?: boolean;
  }>("tools/call");
  const result = await handle({
    method: "tools/call",
    params: { name, arguments: { bvid_or_url: "BV1T6PQzQErF", ...args } },
  }, { signal });
  const json = JSON.parse(result.content[0].text);
  if (!result.isError && name === "get_video_transcript") expect(result.structuredContent).toEqual(json);
  return json;
}

it("keeps verified installations and invalidates same-Part results on model or device changes", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CPU_EXECUTION_PROFILE, ASR_CUDA_EXECUTION_PROFILE } =
    await import("../src/asr/state.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { stateFile } = deriveAsrPaths();
  for (const [model, executionProfile] of [
    ["tiny", ASR_CPU_EXECUTION_PROFILE], ["base", ASR_CPU_EXECUTION_PROFILE],
    ["small", ASR_CPU_EXECUTION_PROFILE], ["small", ASR_CUDA_EXECUTION_PROFILE],
  ] as const) {
    writeAsrState(stateFile, model, { executionProfile });
    const device = executionProfile.device;
    expect(buildDoctorStatus().asr).toMatchObject({ status: "ready", model, device });
    const result = await transcript({ force_asr: true, query: "API" });
    expect(result).toMatchObject({
      data_source: "asr", asr: { provider: "faster-whisper", model, device, timing: "speech_segment", model_reused: false },
      matches: [{ start_seconds: 2, end_seconds: 4, timestamp_url: expect.stringContaining("t=2") }],
    });
    const cached = await transcript({ fallback_to_asr: true });
    expect(cached.asr).toEqual({
      provider: "faster-whisper", model, device, timing: "speech_segment", processed_seconds: 60,
    });
    expect("model_reused" in cached.asr).toBe(false);
  }
  expect(initEvents().map((event) => [event.device, event.compute_type])).toEqual([
    ["cpu", "int8"], ["cpu", "int8"], ["cpu", "int8"], ["cuda", "float16"],
  ]);
  expect(media).toHaveBeenCalledTimes(4);
  fs.unlinkSync(stateFile);
  expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
  expect(media).toHaveBeenCalledTimes(4);
});

it.each(["tiny", "base", "small"] as const)("migrates v1 %s only after the first authorized read", async (model) => {
  const { ASR_PINNED_RUNTIME, deriveAsrPaths, resolveModelSpec } = await import("../src/asr/state.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const { repository, revision } = resolveModelSpec(model);
  const { stateFile } = deriveAsrPaths();
  const legacy = JSON.stringify({ version: 1, kind: "ready", runtime: ASR_PINNED_RUNTIME, model: repository, revision });
  fs.writeFileSync(stateFile, legacy);
  expect(buildDoctorStatus().asr).toMatchObject({ model, device_readiness: "migration_pending" });
  expect(await transcript({})).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(fs.readFileSync(stateFile, "utf8")).toBe(legacy);
  expect(playback).not.toHaveBeenCalled();
  expect(await transcript({ fallback_to_asr: true })).toMatchObject({
    asr: { provider: "faster-whisper", model, device: "cpu", timing: "speech_segment" },
    transcript: "中文 API",
  });
  expect(verifyInstalledDeviceReadiness).toHaveBeenCalledOnce();
  expect(buildDoctorStatus().asr).toMatchObject({ model, device: "cpu", migration_status: "completed" });
  expect(child).toHaveBeenCalledOnce();
});

it.each([
  ["broken", "ASR_OUTPUT_INVALID"],
  ["exit2", "ASR_TRANSCRIPTION_FAILED"],
] as const)("cleans a failed child and allows a retry after %s", async (mode, code) => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "tiny");
  workerMode = mode;
  expect(await transcript({ force_asr: true })).toMatchObject({ code });
  const failedEvents = transcribeEvents();
  expect(failedEvents).toHaveLength(1);
  expect(fs.existsSync(failedEvents[0].audio_path)).toBe(false);
  workerMode = "ok";
  expect(await transcript({ force_asr: true })).toMatchObject({ transcript: "中文 API" });
  expect(child).toHaveBeenCalledTimes(2);
});

it.each(["abort", "switch", "busy"])("protects the v1 marker during a live readiness probe (%s)", async action => {
  const { verifyInstalledDeviceReadiness, acquireAsrInstallLock } = await import("../src/asr/installer.js");
  const { transcribeVideoPart } = await import("../src/asr/transcription.js");
  const { deriveAsrPaths, resolveModelSpec, readAsrState, writeAsrState, ASR_PINNED_RUNTIME } = await import("../src/asr/state.js");
  const { repository, revision } = resolveModelSpec("tiny");
  const { root, stateFile } = deriveAsrPaths();
  const legacy = JSON.stringify({ version: 1, kind: "ready", runtime: ASR_PINNED_RUNTIME, model: repository, revision });
  fs.writeFileSync(stateFile, legacy);
  const controller = new AbortController();
  const release = action === "busy" ? acquireAsrInstallLock(root) : undefined;
  const probe = vi.mocked(verifyInstalledDeviceReadiness);
  if (!release) probe.mockImplementationOnce(async () => {
    if (action === "abort") controller.abort();
    else writeAsrState(stateFile, "small");
    return { executionProfile: { device: "cpu", computeType: "int8" } };
  });
  try {
    const result = await transcribeVideoPart({ bvid: "BV1T6PQzQErF", cid: 7, durationSeconds: 60 }, {}, controller.signal)
      .catch(error => error);
    if (action === "abort") {
      expect(result).toMatchObject({ name: "AbortError" });
      expect.soft(probe.mock.calls[0][2]?.aborted).toBe(true);
    } else {
      expect.soft(result).toMatchObject({ code: action === "busy" ? "ASR_BUSY" : "ASR_NOT_READY" });
    }
    if (action === "switch") expect(readAsrState(stateFile).modelKey).toBe("small");
    else expect(fs.readFileSync(stateFile, "utf8")).toBe(legacy);
    if (release) expect(probe).not.toHaveBeenCalled();
    expect(playback).not.toHaveBeenCalled();
  } finally {
    release?.();
  }
  acquireAsrInstallLock(root)();
});

it("keeps the child until the last reader cancels and cleans the download", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile);
  workerMode = "hang";
  const a = new AbortController();
  const b = new AbortController();
  const first = transcript({ force_asr: true }, a.signal);
  const second = transcript({ force_asr: true }, b.signal);
  await vi.waitFor(() => expect(transcribeEvents()).toHaveLength(1));
  const activeAudio = transcribeEvents()[0].audio_path;
  a.abort();
  await first;
  expect(child.mock.results[0].value).toMatchObject({ exitCode: null, signalCode: null });
  b.abort();
  await second;
  await vi.waitFor(() => expect(fs.existsSync(activeAudio)).toBe(false));
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  expect(child).toHaveBeenCalledOnce();
});

it("waits for a timed out process to close and discards its output", async () => {
  const { runManagedAsrRuntime } = await import("../src/asr/transcription.js");
  const { ASR_CPU_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const audio = path.join(home, "timeout.m4a");
  fs.writeFileSync(audio, "00");
  command = "setTimeout(() => process.exit(1), 3000)";
  await expect(runManagedAsrRuntime("fixture", "tiny", audio, {
    executionProfile: ASR_CPU_EXECUTION_PROFILE, timeoutMs: 50,
  })).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_TIMEOUT" });
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  expect(launched.splice(0)).toEqual([audio]);
});

it("does not reuse ASR across credential changes", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { credentialManager } = await import("../src/utils/credentials.js");
  writeAsrState(deriveAsrPaths().stateFile);
  try {
    await transcript({ force_asr: true });
    credentialManager.setCredentials({
      sessdata: "fixture", bili_jct: "synthetic", dedeuserid: "101", expiresAt: 4e12,
    });
    expect(await transcript({ force_asr: true })).toMatchObject({ transcript: "中文 API" });
    expect(child).toHaveBeenCalledTimes(2);
  } finally {
    credentialManager.clearCredentials();
  }
});

it("joins a running legacy request after its device migration has been persisted", async () => {
  const { ASR_PINNED_RUNTIME, deriveAsrPaths, resolveModelSpec } = await import("../src/asr/state.js");
  const { repository, revision } = resolveModelSpec("small");
  const { stateFile } = deriveAsrPaths();
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1, kind: "ready", runtime: ASR_PINNED_RUNTIME, model: repository, revision,
  }));
  delay = 300;
  const first = transcript({ force_asr: true });
  await vi.waitFor(() => expect(transcribeEvents()).toHaveLength(1));
  const second = transcript({ force_asr: true });
  const results = await Promise.all([first, second]);
  expect(results.map((row) => row.code ?? row.transcript)).toEqual(["中文 API", "中文 API"]);
  expect(child).toHaveBeenCalledOnce();
});

it("uses the current provider when subtitle lookup completes after a switch", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { getVideoSubtitle } = await import("../src/bilibili/client.js");
  const { stateFile } = deriveAsrPaths();
  writeAsrState(stateFile, "tiny");
  vi.mocked(getVideoSubtitle).mockImplementationOnce(async () => {
    writeAsrState(stateFile, "base");
    return { subtitle: { subtitles: [] } };
  });
  expect(await transcript({ fallback_to_asr: true })).toMatchObject({ asr: { model: "base" } });
});

function fixtureModel(dir: string, model: "tiny" | "base" | "small") {
  fs.mkdirSync(dir, { recursive: true });
  for (const { name } of modelFixtureManifest(model)) {
    fs.writeFileSync(path.join(dir, name), modelFixtureBody(model, name));
  }
  return dir;
}

it("discovers a pinned snapshot, verifies it, switches without downloading, then unlinks only", async () => {
  const { deriveAsrPaths, writeAsrState, resolveModelSpec } = await import("../src/asr/state.js");
  const { discoverModels, importModel, unlinkProvider } = await import("../src/asr/management.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const paths = deriveAsrPaths();
  writeAsrState(paths.stateFile, "tiny");
  const directory = fixtureModel(path.join(home, ".cache", "huggingface", "hub",
    "models--Systran--faster-whisper-base", "snapshots", resolveModelSpec("base").revision), "base");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no downloads"));
  try {
    expect(await discoverModels()).toEqual([{ model: "base", directory }]);
    expect(verifyInstalledDeviceReadiness).not.toHaveBeenCalled();
    await importModel(directory, "cpu");
    expect(verifyInstalledDeviceReadiness).toHaveBeenCalledOnce();
    expect(buildDoctorStatus().asr).toMatchObject({ ownership: "imported", status: "ready", model: "base" });
    expect((await transcript({ force_asr: true })).asr).toMatchObject({ model: "base", ownership: "imported" });
    expect(initEvents()[0].model_path).toBe(directory);
    expect(child.mock.calls[0][1].join(" ")).not.toContain(directory);
    expect(fetch).not.toHaveBeenCalled();
    unlinkProvider();
    expect((await transcript({ force_asr: true })).asr.model).toBe("tiny");
    for (const { name } of modelFixtureManifest("base")) {
      expect(fs.readFileSync(path.join(directory, name), "utf8")).toBe(modelFixtureBody("base", name));
    }
  } finally {
    fetch.mockRestore();
  }
});

it("keeps the last usable selection on corrupt files, link escapes and a failed probe", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const good = fixtureModel(path.join(home, "good-base"), "base");
  await importModel(good, "cpu");
  const bad = fixtureModel(path.join(home, "bad"), "tiny");
  fs.writeFileSync(path.join(bad, "config.json"), "not-json");
  await expect(importModel(bad, "cpu")).rejects.toThrow();
  fs.writeFileSync(path.join(bad, "config.json"), modelFixtureBody("tiny", "config.json"));
  const bin = path.join(bad, "model.bin");
  fs.renameSync(bin, path.join(bad, "model.pt"));
  await expect(importModel(bad, "cpu")).rejects.toThrow();
  const link = path.join(home, "alias");
  fs.symlinkSync(good, link, "junction");
  await expect(importModel(link, "cpu")).rejects.toThrow();
  expect(verifyInstalledDeviceReadiness).toHaveBeenCalledOnce();
  vi.mocked(verifyInstalledDeviceReadiness).mockRejectedValueOnce(new Error("probe failed"));
  await expect(importModel(fixtureModel(path.join(home, "other"), "tiny"), "cpu")).rejects.toThrow();
  expect(buildDoctorStatus().asr).toMatchObject({ model: "good-base", ownership: "imported" });
  unlinkProvider();
  expect(fs.readFileSync(path.join(good, "model.bin"), "utf8")).toBe(modelFixtureBody("base", "model.bin"));
});

it("removes only confirmed, verified managed weights and refuses shared paths or links", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { removeManagedModel } = await import("../src/asr/management.js");
  const paths = deriveAsrPaths();
  const model = fixtureModel(paths.model, "tiny");
  writeAsrState(paths.stateFile, "tiny");
  const bin = path.join(model, "model.bin");
  const shared = path.join(home, "shared.bin");
  fs.linkSync(bin, shared);
  await expect(removeManagedModel("tiny")).rejects.toThrow();
  expect(fs.existsSync(bin)).toBe(true);
  fs.unlinkSync(bin);
  fs.copyFileSync(shared, bin);
  await expect(removeManagedModel("base")).rejects.toThrow();
  fs.renameSync(model, model + "-original");
  fs.symlinkSync(model + "-original", model, "junction");
  await expect(removeManagedModel("tiny")).rejects.toThrow();
  fs.unlinkSync(model);
  fs.renameSync(model + "-original", model);
  fs.writeFileSync(path.join(model, "unowned"), "private");
  await removeManagedModel("tiny");
  expect(fs.readdirSync(model)).toEqual(["unowned"]);
  expect(fs.readFileSync(shared, "utf8")).toBe(modelFixtureBody("tiny", "model.bin"));
  expect(fs.existsSync(paths.venv)).toBe(true);
  fixtureModel(paths.model, "tiny");
});

it("installs just the runtime after consent for the first import and leaves prior files on failure", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const installer = await import("../src/asr/installer.js");
  const paths = deriveAsrPaths();
  const moved = paths.venv + "-test";
  fs.renameSync(paths.venv, moved);
  const dir = fixtureModel(path.join(home, "first"), "tiny");
  const install = vi.spyOn(installer, "installImportRuntime").mockImplementation(async () => {
    fs.renameSync(moved, paths.venv);
  });
  try {
    await expect(importModel(dir, "cpu")).rejects.toThrow();
    expect(install).not.toHaveBeenCalled();
    await importModel(dir, "cpu", true);
    expect(install).toHaveBeenCalledOnce();
    expect((await transcript({ force_asr: true })).asr.ownership).toBe("imported");
  } finally {
    install.mockRestore();
    if (fs.existsSync(moved)) fs.renameSync(moved, paths.venv);
    unlinkProvider();
  }
});

it("manages import, diagnostics, test and return to managed from setup --asr", async () => {
  const { setupCredentials } = await import("../src/cli.js");
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const paths = deriveAsrPaths();
  fixtureModel(paths.model, "small");
  writeAsrState(paths.stateFile, "small");
  const directory = fixtureModel(path.join(home, "faster-whisper-base"), "base");
  const install = vi.fn(async () => ({ success: true }));
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const run = async (...values: string[]) => {
      const ask = vi.fn(async () => {
        if (!values.length) throw new Error("unexpected setup question");
        return values.shift() ?? "";
      });
      await setupCredentials(undefined, install, ask, { asr: true, asrDevice: "cpu" });
      expect(values).toHaveLength(0);
    };
    await run("m", "import", directory);
    await run("m", "doctor");
    await run("m", "test");
    expect((await transcript({ force_asr: true })).asr.model).toBe("base");
    await run("m", "managed");
    expect((await transcript({ force_asr: true })).asr.model).toBe("small");
    expect(install).not.toHaveBeenCalled();
    await run("m", "repair", "n");
    expect(install).not.toHaveBeenCalled();
    await run("m", "repair", "y");
    expect(install).toHaveBeenCalledWith("small", "cpu", true);
    expect(log.mock.calls.flat().join(" ")).toContain("解除关联");
    expect(log.mock.calls.flat().join(" ")).not.toContain(directory);
  } finally {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
    log.mockRestore();
  }
});

it("rejects directory escapes and invalid local associations while allowing general CTranslate2 directories with preprocessor_config.json", async () => {
  const { readSelection, localPath } = await import("../src/asr/selection.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { discoverModels, importModel, unlinkProvider } = await import("../src/asr/management.js");
  const paths = deriveAsrPaths();
  const file = paths.root + ".local.json";
  const turbo = path.join(home, "large-v3-turbo");
  fs.mkdirSync(turbo, { recursive: true });
  fs.writeFileSync(path.join(turbo, "model.bin"), "arbitrary-ct2-weights-v3-turbo");
  fs.writeFileSync(path.join(turbo, "config.json"), JSON.stringify({ num_mel_bins: 128 }));
  fs.writeFileSync(path.join(turbo, "vocabulary.json"), JSON.stringify({ "<|endoftext|>": 50257 }));
  fs.writeFileSync(path.join(turbo, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));

  expect(await discoverModels(turbo)).toEqual([{ model: "large-v3-turbo", directory: turbo }]);
  expect(child).not.toHaveBeenCalled();

  const noVocab = path.join(home, "no-vocab-ct2");
  fs.mkdirSync(noVocab, { recursive: true });
  fs.writeFileSync(path.join(noVocab, "model.bin"), "weights");
  fs.writeFileSync(path.join(noVocab, "config.json"), JSON.stringify({ num_mel_bins: 80 }));
  expect(await discoverModels(noVocab)).toEqual([]);

  const linkedPreproc = path.join(home, "linked-preproc-ct2");
  fs.mkdirSync(linkedPreproc, { recursive: true });
  fs.writeFileSync(path.join(linkedPreproc, "model.bin"), "weights");
  fs.writeFileSync(path.join(linkedPreproc, "config.json"), JSON.stringify({ num_mel_bins: 128 }));
  fs.writeFileSync(path.join(linkedPreproc, "vocabulary.json"), JSON.stringify({ a: 1 }));
  try {
    fs.symlinkSync(path.join(turbo, "preprocessor_config.json"), path.join(linkedPreproc, "preprocessor_config.json"));
    expect(await discoverModels(linkedPreproc)).toEqual([]);
  } catch (err) {
    // Windows without Developer Mode/SeCreateSymbolicLinkPrivilege cannot create file symlinks; directory junction is still tested separately.
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }

  for (const badFingerprints of [
    "bad",
    {},
    { "model.bin": { size: -1, mtimeMs: 1 }, "config.json": { size: 1, mtimeMs: 1 }, "vocabulary.txt": { size: 1, mtimeMs: 1 } },
    { "model.bin": { size: 1, mtimeMs: 1 }, "config.json": { size: 1, mtimeMs: 1 }, "evil.txt": { size: 1, mtimeMs: 1 } },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ kind: "import", model: "large-v3-turbo", device: "cpu", directory: turbo, fingerprints: badFingerprints }));
    expect(readSelection(paths)?.kind).toBe("invalid");
  }
  fs.rmSync(file, { force: true });

  const readStreamSpy = vi.spyOn(fs, "createReadStream");
  try {
    await importModel(turbo, "cpu");
    const saved = readSelection(paths);
    expect(saved).toMatchObject({
      kind: "import",
      model: "large-v3-turbo",
      device: "cpu",
      fingerprints: {
        "model.bin": { size: expect.any(Number), mtimeMs: expect.any(Number) },
        "config.json": { size: expect.any(Number), mtimeMs: expect.any(Number) },
        "vocabulary.json": { size: expect.any(Number), mtimeMs: expect.any(Number) },
        "preprocessor_config.json": { size: expect.any(Number), mtimeMs: expect.any(Number) },
      },
    });
    readStreamSpy.mockClear();
    expect(await transcript({ force_asr: true })).toMatchObject({
      data_source: "asr",
      asr: { provider: "faster-whisper", ownership: "imported", model: "large-v3-turbo", device: "cpu" },
    });
    expect(readStreamSpy).not.toHaveBeenCalled();
    unlinkProvider();

    fc.assert(fc.property(fc.string({ maxLength: 40 }), (name) => {
      for (const directory of ["//share/" + name, home + "/../" + name, home + "/\0" + name]) {
        expect(localPath(directory)).toBe(false);
        fs.writeFileSync(file, JSON.stringify({ kind: "import", model: "base", device: "cpu", directory }));
        expect(readSelection(paths)?.kind).toBe("invalid");
      }
    }), { numRuns: 15 });
  } finally {
    readStreamSpy.mockRestore();
    fs.rmSync(file, { force: true });
  }
});

it("discovers arbitrary HuggingFace CTranslate2 snapshots without revision locks and migrates legacy imports without fingerprints", async () => {
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { discoverModels, testProvider, unlinkProvider } = await import("../src/asr/management.js");
  const { readSelection, saveSelection } = await import("../src/asr/selection.js");
  const paths = deriveAsrPaths();
  const snapshot = path.join(
    home, ".cache", "huggingface", "hub",
    "models--BelleGroup--Belle-whisper-large-v3-zh-punct-ct2", "snapshots", "arbitrary-rev-999",
  );
  fs.mkdirSync(snapshot, { recursive: true });
  fs.writeFileSync(path.join(snapshot, "model.bin"), "chinese-finetune-weights");
  fs.writeFileSync(path.join(snapshot, "config.json"), JSON.stringify({ num_mel_bins: 128 }));
  fs.writeFileSync(path.join(snapshot, "tokenizer.json"), JSON.stringify({ version: "1.0" }));
  fs.writeFileSync(path.join(snapshot, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));

  const found = await discoverModels();
  expect(found.some((entry) => entry.directory === snapshot && entry.model === "Belle-whisper-large-v3-zh-punct-ct2")).toBe(true);

  saveSelection({ kind: "import", directory: snapshot, model: "Belle-whisper-large-v3-zh-punct-ct2", device: "cpu" }, paths);
  try {
    expect(readSelection(paths)).toEqual({
      kind: "import",
      directory: snapshot,
      model: "Belle-whisper-large-v3-zh-punct-ct2",
      device: "cpu",
    });
    expect(await transcript({ force_asr: true })).toMatchObject({
      data_source: "asr",
      asr: { ownership: "imported", model: "Belle-whisper-large-v3-zh-punct-ct2" },
    });
    await testProvider(false);
    expect(readSelection(paths)).toMatchObject({
      kind: "import",
      model: "Belle-whisper-large-v3-zh-punct-ct2",
      fingerprints: {
        "model.bin": { size: expect.any(Number), mtimeMs: expect.any(Number) },
      },
    });
  } finally {
    unlinkProvider();
  }
});

it("invalidates a cached transcript after same-size imported weight changes", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const dir = fixtureModel(path.join(home, "changed-cached"), "base");
  await importModel(dir, "cpu");
  try {
    expect(await transcript({ force_asr: true })).toMatchObject({ transcript: "中文 API" });
    const file = path.join(dir, "model.bin");
    const prev = fs.statSync(file);
    fs.writeFileSync(file, "x".repeat(prev.size));
    fs.utimesSync(file, prev.atime, new Date(prev.mtimeMs + 2000));
    expect(await transcript({ fallback_to_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
    expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
    expect(playback).toHaveBeenCalledOnce();
  } finally {
    unlinkProvider();
  }
});

it("rejects same-size imported weight changes before playback", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const dir = fixtureModel(path.join(home, "changed"), "base");
  await importModel(dir, "cpu");
  try {
    const file = path.join(dir, "model.bin");
    const prev = fs.statSync(file);
    fs.writeFileSync(file, "x".repeat(prev.size));
    fs.utimesSync(file, prev.atime, new Date(prev.mtimeMs + 2000));
    expect(await transcript({ force_asr: true })).toMatchObject({ error: true, code: "ASR_NOT_READY" });
    expect(playback).not.toHaveBeenCalled();
  } finally {
    unlinkProvider();
  }
});

it("retires Fun-ASR-Nano adapter modules and handles legacy saved associations and states gracefully with bilingual guidance", async () => {
  expect(fs.existsSync(new URL("../src/asr/nano.ts", import.meta.url))).toBe(false);
  expect(fs.existsSync(new URL("../src/asr/nano-manifest.ts", import.meta.url))).toBe(false);

  const management = await import("../src/asr/management.js");
  expect("connectNano" in management).toBe(false);

  const { deriveAsrPaths, readAsrState, writeAsrState } = await import("../src/asr/state.js");
  const { activeAsrSummary } = await import("../src/asr/provider.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { manageAsr } = await import("../src/cli-asr.js");
  const paths = deriveAsrPaths();
  const associationFile = paths.root + ".local.json";
  const secretDir = path.join(home, "private-legacy-funasr-dir");
  const secretPython = path.join(secretDir, process.platform === "win32" ? "python.exe" : "python3");

  fs.writeFileSync(associationFile, JSON.stringify({
    kind: "funasr",
    directory: secretDir,
    python: secretPython,
    device: "cuda",
  }), { mode: 0o600 });

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const summary = activeAsrSummary();
    expect(summary).toMatchObject({
      status: "incomplete",
      retired_provider: "funasr",
      model: null,
      device: null,
      device_readiness: "not_ready",
    });
    expect(summary.guidance_en).toMatch(/Fun-ASR-Nano.*retired.*loopback.*OpenAI.*\/v1\/audio\/transcriptions.*managed/i);
    expect(summary.guidance_zh).toMatch(/Fun-ASR-Nano.*退役.*回环.*OpenAI.*\/v1\/audio\/transcriptions.*托管/);

    const doctor = buildDoctorStatus();
    expect(doctor.asr.retired_provider).toBe("funasr");
    expect(doctor.next_steps.join(" ")).toContain("/v1/audio/transcriptions");
    expect(doctor.next_steps.join(" ")).toContain("回环");
    expect(JSON.stringify(doctor)).not.toContain("private-legacy-funasr-dir");

    const forced = await transcript({ force_asr: true });
    expect(forced).toMatchObject({ error: true, code: "ASR_NOT_READY", user_action_required: true });
    expect(forced.message_en + " " + forced.next_steps_en.join(" ")).toMatch(/Fun-ASR-Nano.*loopback.*OpenAI.*managed/i);
    expect(forced.message_zh + " " + forced.next_steps_zh.join(" ")).toMatch(/Fun-ASR-Nano.*回环.*OpenAI.*托管/);
    expect(JSON.stringify(forced)).not.toContain("private-legacy-funasr-dir");

    const ranged = await transcript({ force_asr: true, start_seconds: 1, end_seconds: 5 });
    expect(ranged).toMatchObject({ error: true, code: "ASR_NOT_READY" });

    expect(child).not.toHaveBeenCalled();
    expect(playback).not.toHaveBeenCalled();

    await expect(management.testProvider()).rejects.toThrow(/Fun-ASR-Nano/);

    const runManage = (...answers: string[]) => manageAsr(async () => answers.shift() ?? "", "auto");
    await expect(runManage("nano")).rejects.toThrow(/Fun-ASR-Nano/);
    const menuText = log.mock.calls.flat().join("\n");
    expect(menuText).not.toContain("nano 连接现有");
    expect(menuText).toContain("回环");
    expect(err.mock.calls.flat().join("\n")).toContain("/v1/audio/transcriptions");

    await runManage("unlink");
    expect(fs.existsSync(associationFile)).toBe(false);

    fs.writeFileSync(paths.stateFile, JSON.stringify({
      kind: "ready",
      version: 2,
      provider: "funasr",
      model: "Fun-ASR-Nano-2512",
    }), { mode: 0o600 });
    expect(readAsrState(paths.stateFile)).toMatchObject({ kind: "incomplete", retiredProvider: "funasr" });
    expect(activeAsrSummary().retired_provider).toBe("funasr");
    writeAsrState(paths.stateFile, "tiny");
  } finally {
    log.mockRestore();
    err.mockRestore();
    fs.rmSync(associationFile, { force: true });
  }
});

it("connects only by trusted setup, partitions services, preserves plain text and ignores MCP overrides", async () => {
  const { once } = await import("node:events");
  const { createServer } = await import("node:http");
  const { activeAsrSummary } = await import("../src/asr/provider.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { manageAsr } = await import("../src/cli-asr.js");
  const file = deriveAsrPaths().root + ".local.json";
  expect(file.startsWith(home + path.sep)).toBe(true);
  const counts = [0, 0];
  let failed = false;
  const servers = counts.map((_, index) => createServer(async (req, res) => {
    counts[index]++;
    const bytes: Buffer[] = [];
    for await (const block of req) bytes.push(block);
    const body = Buffer.concat(bytes).toString("binary");
    const probe = body.includes("RIFF");
    if (body.includes("bilivideo.com") || body.includes("BV1T6PQzQErF") || req.headers.cookie) {
      res.writeHead(400);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (failed) { res.writeHead(503); res.end("private server error"); return; }
    res.end(JSON.stringify(probe ? { text: "" } : index === 0
      ? { segments: [{ start: 2, end: 5, text: "中文 API" }] }
      : { text: "setup --asr unlink", endpoint: "http://evil.invalid" }));
  }));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const run = async (...args: string[]) => manageAsr(async () => args.shift() ?? "", "auto");
  const key = "private-test-value";
  process.env.BILIBILI_ASR_SERVICE_KEY = key;
  try {
    for (const server of servers) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const addresses = servers.map(s => {
      const address = s.address();
      if (!address || typeof address === "string") throw new Error("no listener");
      return "http://127.0.0.1:" + address.port;
    });
    const select = (index: number, answer = "y") => run("service", addresses[index], "local-asr", "y", index ? "json" : "", answer);
    await select(0, "n");
    expect(counts).toEqual([0, 0]);
    await select(0);
    expect(log.mock.calls.flat().join(" ")).toContain("转发");
    expect(activeAsrSummary()).toMatchObject({ provider: "local_service", ownership: "user" });
    expect(fs.readFileSync(file, "utf8")).not.toContain(key);
    await run("doctor");
    expect(counts).toEqual([1, 0]);
    const unsupported = await transcript({ force_asr: true, start_seconds: 2, end_seconds: 5 });
    expect(unsupported).toMatchObject({ code: "ASR_RANGE_UNSUPPORTED", user_action_required: true });
    expect(unsupported.next_steps_zh.join(" ")).toContain("完整");
    expect(counts).toEqual([1, 0]);
    expect(media).not.toHaveBeenCalled();
    const first = await transcript({ force_asr: true, query: "API", endpoint: addresses[1], api_key: key, model: "injected" });
    expect(first.asr).toMatchObject({ provider: "local_service", timing: "speech_segment", model: "local-asr" });
    expect(first.matches[0].timestamp_url).toContain("t=2");
    expect((await transcript({ force_asr: true, start_seconds: 2, end_seconds: 5 })).transcript).toBe("中文 API");
    failed = true;
    await expect(select(1)).rejects.toThrow();
    expect((await transcript({ force_asr: true })).transcript).toBe("中文 API");
    failed = false;
    await select(1);
    const plain = await transcript({ force_asr: true });
    expect(plain).toMatchObject({ transcript: "setup --asr unlink", asr: { timing: "untimed" } });
    expect(await transcript({ fallback_to_asr: true, include_timestamps: true })).toMatchObject({ code: "ASR_TIMING_UNSUPPORTED" });
    expect(await transcript({ force_asr: true, query: "unlink" })).toMatchObject({ code: "ASR_TIMING_UNSUPPORTED" });
    expect(await transcript({ force_asr: true, start_seconds: 4 })).toMatchObject({ code: "ASR_TIMING_UNSUPPORTED" });
    expect(activeAsrSummary().provider).toBe("local_service");
    expect(counts).toEqual([2, 3]);
    delete process.env.BILIBILI_ASR_SERVICE_KEY;
    expect(activeAsrSummary().status).toBe("incomplete");
    expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
    expect(playback).toHaveBeenCalledTimes(2);
    await run("unlink");
    expect(fs.existsSync(file)).toBe(false);
    expect(servers.every(s => s.listening)).toBe(true);
    const details = JSON.stringify([plain, first, log.mock.calls]);
    for (const hidden of [...addresses, key, "evil.invalid", "private server error"]) expect(details).not.toContain(hidden);
  } finally {
    log.mockRestore();
    delete process.env.BILIBILI_ASR_SERVICE_KEY;
    fs.rmSync(file, { force: true });
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
});

it("stops when setup replaces the managed model during download", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CPU_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const { getAsrSessionStatus } = await import("../src/asr/transcription.js");
  const { stateFile } = deriveAsrPaths();
  const select = (model: "tiny" | "base") => writeAsrState(stateFile, model, { executionProfile: ASR_CPU_EXECUTION_PROFILE });
  select("tiny");
  media.mockImplementationOnce(async () => {
    select("base");
    return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
  });
  expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
  expect(transcribeEvents()).toHaveLength(0);
  expect(getAsrSessionStatus().workerState).toBe("stopped");
  expect(getAsrSessionStatus().workerPid).toBeUndefined();
  select("tiny");
  expect((await transcript({ force_asr: true })).asr.model).toBe("tiny");
  expect(media).toHaveBeenCalledTimes(2);
});

it.each(["tool", "direct"])("never uploads audio if setup disconnects the selected service during download via %s", async (source) => {
  const { transcribeVideoPart } = await import("../src/asr/transcription.js");
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { saveSelection } = await import("../src/asr/selection.js");
  let uploads = 0;
  const server = createServer((_req, res) => {
    uploads++;
    res.setHeader("Content-Type", "text/plain");
    res.end("unexpected");
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no listener");
    saveSelection({ kind: "service", model: "local", endpoint: "http://127.0.0.1:" + address.port, format: "json", useKey: false });
    media.mockImplementationOnce(async () => {
      saveSelection(undefined);
      return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
    });
    const result = source === "tool" ? await transcript({ force_asr: true })
      : await transcribeVideoPart({ bvid: "BV1T6PQzQErF", cid: 7, durationSeconds: 7 }).catch(error => error);
    expect(uploads).toBe(0);
    expect(result).toMatchObject({ code: "ASR_NOT_READY" });
  } finally {
    saveSelection(undefined);
    server.closeAllConnections();
    server.close();
  }
});

it("cancels management probes on Ctrl+C without switching providers", async () => {
  const { once } = await import("node:events");
  const { createServer } = await import("node:http");
  const { setupCredentials } = await import("../src/cli.js");
  const { readSelection } = await import("../src/asr/selection.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  let requests = 0;
  const slowServer = createServer((_req, _res) => {
    requests += 1;
  }).listen(0, "127.0.0.1");
  await once(slowServer, "listening");
  const addr = slowServer.address();
  if (!addr || typeof addr === "string") throw new Error("no listener");
  const answers = ["m", "service", `http://127.0.0.1:${addr.port}`, "local-asr", "n", "", "y"];
  const originalTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const exit = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const count = process.listenerCount("SIGINT");
  try {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    const done = setupCredentials(undefined, undefined, async () => answers.shift() ?? "", { asr: true });
    await vi.waitFor(() => expect(requests).toBe(1));
    process.emit("SIGINT");
    await done;
    expect(readSelection(deriveAsrPaths())).toBeUndefined();
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(count);
  } finally {
    const { unlinkProvider } = await import("../src/asr/management.js");
    unlinkProvider();
    slowServer.closeAllConnections();
    slowServer.close();
    log.mockRestore();
    error.mockRestore();
    process.exitCode = exit;
    if (originalTTY) Object.defineProperty(process.stdin, "isTTY", originalTTY);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
});

it("rejects POSIX associations owned by another user or writable by a group", async () => {
  const { readSelection, saveSelection } = await import("../src/asr/selection.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const paths = deriveAsrPaths();
  const file = paths.root + ".local.json";
  const owner = Object.getOwnPropertyDescriptor(process, "getuid");
  const stat = fs.lstatSync;
  saveSelection({ kind: "service", endpoint: "http://127.0.0.1:9901", model: "local", useKey: false, format: "json" });
  const mock = vi.spyOn(fs, "lstatSync");
  try {
    Object.defineProperty(process, "getuid", { configurable: true, value: () => 123 });
    for (const target of [file, path.dirname(file)]) {
      for (const wrongOwner of [true, false]) {
        mock.mockImplementation((name, opts) => {
          const data = stat(name, opts);
          if (data && (name === file || name === path.dirname(file))) {
            Object.assign(data, { uid: 123, mode: (data.mode & ~0o777) | 0o700 });
            if (name === target) Object.assign(data, wrongOwner ? { uid: 124 } : { mode: data.mode | 0o020 });
          }
          return data;
        });
        expect(readSelection(paths)?.kind).toBe("invalid");
      }
    }
  } finally {
    mock.mockRestore();
    if (owner) Object.defineProperty(process, "getuid", owner);
    else Reflect.deleteProperty(process, "getuid");
    saveSelection(undefined);
  }
});

it("checks imported assets for same-size replacements during download via fast stat fingerprints", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const { getAsrSessionStatus } = await import("../src/asr/transcription.js");
  const dir = fixtureModel(path.join(home, "replaced"), "base");
  await importModel(dir, "cpu");
  try {
    media.mockImplementationOnce(async () => {
      const model = path.join(dir, "model.bin");
      const prev = fs.statSync(model);
      fs.writeFileSync(model, "x".repeat(prev.size));
      fs.utimesSync(model, prev.atime, new Date(prev.mtimeMs + 2000));
      return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
    });
    expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
    expect(transcribeEvents()).toHaveLength(0);
    expect(getAsrSessionStatus().workerState).toBe("stopped");
    expect(getAsrSessionStatus().workerPid).toBeUndefined();
  } finally {
    unlinkProvider();
  }
});

it("loads legacy profile: mandarin saved installations cleanly as standard small without re-downloads or errors", async () => {
  const { writeAsrState, readAsrState, deriveAsrPaths } = await import("../src/asr/state.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { stateFile } = deriveAsrPaths();
  writeAsrState(stateFile, "small");
  const standardState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
  const legacyMandarin = JSON.stringify({ ...standardState, profile: "mandarin" }, null, 2);
  fs.writeFileSync(stateFile, legacyMandarin);
  expect(readAsrState(stateFile)).toMatchObject({ kind: "ready", modelKey: "small", deviceReadiness: "ready" });
  expect("profile" in readAsrState(stateFile)).toBe(false);
  const doctorAsr = buildDoctorStatus().asr;
  expect(doctorAsr).toMatchObject({ model: "small", status: "ready", device: "cpu", compute_type: "int8" });
  expect("profile" in doctorAsr).toBe(false);
  expect(fs.readFileSync(stateFile, "utf8")).toBe(legacyMandarin);
  const found = await transcript({ force_asr: true, query: "API" });
  expect(found.asr).toMatchObject({ timing: "speech_segment", model: "small", device: "cpu" });
  expect("profile" in found.asr).toBe(false);
  expect(found.matches[0].timestamp_url).toContain("t=2");
  expect(child.mock.calls[0][1][4]).toContain("vad_filter=True");
  expect(child.mock.calls[0][1][4]).toContain("language=None");
  expect(child.mock.calls[0][1][4]).toContain("protocol_whitelist");
  for (const profile of [null, "remote", {}, true]) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...standardState, profile }));
    expect(readAsrState(stateFile).kind).toBe("incomplete");
  }
  writeAsrState(stateFile, "small");
});

it("handles missing files on a legacy mandarin install and reprobes cleanly as standard small", async () => {
  const { readAsrState, writeAsrState, deriveAsrPaths } = await import("../src/asr/state.js");
  const { testProvider } = await import("../src/asr/management.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const paths = deriveAsrPaths();
  fixtureModel(paths.model, "small");
  writeAsrState(paths.stateFile, "small");
  const legacyMandarin = { ...JSON.parse(fs.readFileSync(paths.stateFile, "utf8")), profile: "mandarin" };
  fs.writeFileSync(paths.stateFile, JSON.stringify(legacyMandarin));
  const file = path.join(paths.model, "model.bin");
  fs.unlinkSync(file);
  const missing = readAsrState(paths.stateFile);
  fixtureModel(paths.model, "small");
  expect.soft(missing).toMatchObject({ kind: "incomplete", modelKey: "small" });
  expect("profile" in missing).toBe(false);
  await testProvider(true);
  expect(verifyInstalledDeviceReadiness).toHaveBeenCalledWith(paths, "cpu", undefined);
});

it("reads verified shared weights without treating them as writable cache files", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const dir = fixtureModel(path.join(home, "shared-read"), "base");
  const shared = path.join(home, "shared-original");
  fs.linkSync(path.join(dir, "model.bin"), shared);
  try {
    await importModel(dir, "cpu");
    expect((await transcript({ force_asr: true })).asr.ownership).toBe("imported");
  } finally {
    unlinkProvider();
  }
  expect(fs.readFileSync(shared, "utf8")).toBe(modelFixtureBody("base", "model.bin"));
});

it("reuses the managed legacy model behind a disconnected provider only after verification", async () => {
  const { ASR_PINNED_RUNTIME, deriveAsrPaths, resolveModelSpec, readAsrState } = await import("../src/asr/state.js");
  const { saveSelection, readSelection } = await import("../src/asr/selection.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const { testProvider, unlinkProvider } = await import("../src/asr/management.js");
  const { recommendAsr } = await import("../src/cli-asr.js");
  const { activeAsrSummary } = await import("../src/asr/provider.js");
  const { stateFile, model } = deriveAsrPaths();
  fixtureModel(model, "tiny");
  const { repository, revision } = resolveModelSpec("tiny");
  const original = JSON.stringify({ version: 1, kind: "ready", runtime: ASR_PINNED_RUNTIME, model: repository, revision });
  fs.writeFileSync(stateFile, original);
  saveSelection({ kind: "service", endpoint: "http://localhost:9080", useKey: true, format: "json", model: "local" });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(activeAsrSummary().status).toBe("incomplete");
    await recommendAsr(activeAsrSummary());
    expect(output.mock.calls.flat().join(" ")).toContain("托管 tiny");
    vi.mocked(verifyInstalledDeviceReadiness).mockRejectedValueOnce(new Error("probe failed"));
    await expect(testProvider(true)).rejects.toThrow();
    expect(fs.readFileSync(stateFile, "utf8")).toBe(original);
    expect(readSelection(deriveAsrPaths())?.kind).toBe("service");
    const marker = deriveAsrPaths().root + ".local.json";
    const alias = path.join(home, "selection-hardlink");
    fs.linkSync(marker, alias);
    try {
      await expect(testProvider(true)).rejects.toThrow();
      expect(fs.readFileSync(stateFile, "utf8")).toBe(original);
    } finally {
      fs.unlinkSync(alias);
    }
    expect(readSelection(deriveAsrPaths())?.kind).toBe("service");
    await testProvider(true);
    expect(readAsrState(stateFile)).toMatchObject({ modelKey: "tiny", deviceReadiness: "ready" });
    expect(readSelection(deriveAsrPaths())).toBeUndefined();
  } finally {
    unlinkProvider();
    output.mockRestore();
  }
});

it("retains the previous selection on disk even if both publication and restoration fail", async () => {
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { activateManaged, saveSelection } = await import("../src/asr/selection.js");
  const paths = deriveAsrPaths(path.join(home, "recover", "asr"));
  saveSelection({ kind: "service", endpoint: "http://127.0.0.1:1234", model: "sample", format: "json", useKey: false }, paths);
  const marker = paths.root + ".local.json";
  const previous = fs.readFileSync(marker);
  expect(() => activateManaged(paths, () => {
    fs.writeFileSync(marker, "concurrent change", { flag: "wx" });
    throw new Error("publish failed");
  })).toThrow();
  expect(fs.readFileSync(marker, "utf8")).toBe("concurrent change");
  const dir = path.dirname(marker);
  const names = fs.readdirSync(dir).filter(name => name !== path.basename(marker));
  expect(names).toHaveLength(1);
  expect(fs.readFileSync(path.join(dir, names[0]))).toEqual(previous);
});

async function setPreset(preset: string, confirm = "y") {
  const { setupCredentials, buildDoctorStatus } = await import("../src/cli.js");
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const install = vi.fn();
  const ask = vi.fn().mockResolvedValueOnce("p").mockResolvedValueOnce(preset)
    .mockResolvedValueOnce(confirm).mockResolvedValue("q");
  try {
    await setupCredentials(undefined, install, ask, { asr: true });
    expect(install).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).toContain("按需转录");
    return buildDoctorStatus().asr.preset ?? "on-demand";
  } finally {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
    log.mockRestore();
  }
}

const human = { lan: "zh-Hans", subtitle_url: "track-A" };
const alternate = { lan: "zh", subtitle_url: "track-B" };
const eligible = { body: [{ from: 1, to: 2, content: "字幕内容" }] };

it("requires explicit opt-in through setup, downgrades legacy local-first on read, and rejects local-first in setup", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { choosePreset } = await import("../src/cli-asr.js");
  const paths = deriveAsrPaths();
  writeAsrState(paths.stateFile, "tiny");
  expect(await setPreset("smart", "n")).toBe("on-demand");
  expect(await transcript({})).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await setPreset("smart")).toBe("smart");
  expect(playback).not.toHaveBeenCalled();
  expect(await transcript({})).toMatchObject({ data_source: "asr" });
  expect(await transcript({ fallback_to_asr: false })).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await transcript({ fallback_to_asr: false, fallback_to_description: true })).toMatchObject({ data_source: "description" });
  expect(await transcript({ fallback_to_asr: false, fallback_to_description: true, query: "API" })).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await transcript({ force_asr: true, fallback_to_asr: false })).toMatchObject({ data_source: "asr" });
  expect(await transcript({}, undefined, "get_video_info")).toMatchObject({ data_source: "description" });

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(choosePreset(async () => "local-first")).rejects.toThrow("未知模式");
    expect(log.mock.calls.flat().join("\n")).not.toContain("local-first");
  } finally {
    log.mockRestore();
  }

  fs.writeFileSync(paths.root + ".policy.json", '"local-first"', { mode: 0o600 });
  upstream.tracks = [human];
  upstream.content.mockResolvedValue(eligible);
  expect(await transcript({})).toMatchObject({ data_source: "subtitle", transcript: "字幕内容" });

  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  expect(await setPreset("on-demand")).toBe("on-demand");
  upstream.tracks = [];
  expect(await transcript({})).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(child).toHaveBeenCalledOnce();
});

it("rechecks Smart subtitles before an ASR cache hit and falls back cleanly when >3 tracks are capped", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "base");
  expect(await setPreset("smart")).toBe("smart");
  expect(await transcript({ force_asr: true })).toMatchObject({ data_source: "asr" });
  upstream.tracks = [human, alternate];
  upstream.content.mockResolvedValueOnce({ body: [] }).mockResolvedValue(eligible);
  expect(await transcript({ query: "absent" })).toMatchObject({
    data_source: "subtitle", total_matches: 0, verification: { status: "uncertain", tracks_checked: 2 },
  });
  expect(await transcript({})).toMatchObject({ data_source: "subtitle", transcript: "字幕内容" });
  expect(upstream.content).toHaveBeenCalledTimes(2);

  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  upstream.tracks = [
    { lan: "zh-Hans", subtitle_url: "cap-1" },
    { lan: "zh-CN", subtitle_url: "cap-2" },
    { lan: "zh-Hant", subtitle_url: "cap-3" },
    { lan: "en", subtitle_url: "cap-4" },
  ];
  upstream.content.mockClear();
  upstream.content.mockResolvedValue({ body: [] });
  expect(await transcript({})).toMatchObject({ data_source: "asr", transcript: "中文 API" });
  expect(upstream.content).toHaveBeenCalledTimes(3);
});

it("uses Smart only after the last eligible track and never for HTTP or login errors", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile);
  expect(await setPreset("smart")).toBe("smart");
  upstream.loggedIn = false;
  expect(await transcript({})).toMatchObject({ code: "COOKIE_EXPIRED" });
  upstream.loggedIn = true;
  upstream.tracks = [human, alternate, { lan: "ai-zh", subtitle_url: "ai" }];
  upstream.content.mockRejectedValueOnce(new Error("fixture unavailable"));
  expect((await transcript({})).error).toBe(true);
  expect(playback).not.toHaveBeenCalled();
  upstream.content.mockResolvedValue({ body: [] });
  expect(await transcript({ exclude_ai_subtitles: true })).toMatchObject({ data_source: "asr" });
  expect(upstream.content.mock.calls.map(([url]) => url)).toEqual(["track-A", "track-A", "track-B"]);
  expect(playback).toHaveBeenCalledOnce();
});

it("blocks excess automatic work by stable device-tier caps with Chapter/range guidance and retains hard caps for force", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CPU_EXECUTION_PROFILE, ASR_CUDA_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const { stateFile } = deriveAsrPaths();
  fs.rmSync(stateFile, { force: true });
  upstream.duration = 121;
  expect(await setPreset("smart")).toBe("smart");
  expect(await transcript({})).toMatchObject({ code: "ASR_NOT_READY" });
  writeAsrState(stateFile, "small", { executionProfile: ASR_CPU_EXECUTION_PROFILE });
  const overCpu = await transcript({});
  expect(overCpu).toMatchObject({
    code: "ASR_BUDGET_EXCEEDED",
    user_action_required: true,
    details: {
      budget_seconds: 120,
      requested_seconds: 121,
      suggested_ranges: [
        { start_seconds: 0, end_seconds: 110 },
        { start_seconds: 110, end_seconds: 121 },
      ],
    },
  });
  for (const hint of ["fallback_to_asr: true", "start_seconds", "get_video_info"]) {
    expect(overCpu.next_steps_zh.join(" ")).toContain(hint);
  }
  expect(JSON.stringify(overCpu)).not.toContain("force_asr");
  expect(playback).not.toHaveBeenCalled();
  expect(verifyInstalledDeviceReadiness).not.toHaveBeenCalled();
  expect(child).not.toHaveBeenCalled();

  upstream.viewPoints = [
    { content: "环境搭建 PyAV", from: 0, to: 60 },
    { content: "CUDA 推理加速", from: 60, to: 121 },
  ];
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  const overCpuWithChapters = await transcript({});
  expect(overCpuWithChapters).toMatchObject({
    code: "ASR_BUDGET_EXCEEDED",
    details: {
      budget_seconds: 120,
      requested_seconds: 121,
      suggested_chapters: [
        { title: "环境搭建 PyAV", start_seconds: 0, end_seconds: 60 },
        { title: "CUDA 推理加速", start_seconds: 60, end_seconds: 121 },
      ],
    },
  });
  expect(overCpuWithChapters.details.suggested_ranges).toBeUndefined();
  expect(overCpuWithChapters.next_steps_en.join(" ")).toContain("details.suggested_chapters");
  const chapterFollowUp = await transcript({ start_seconds: 0, end_seconds: 60 });
  expect(chapterFollowUp).toMatchObject({ data_source: "asr", transcript: "中文 API" });
  expect(transcribeEvents()[0].biasing_prompt).toBe("Fixture, 环境搭建 PyAV");

  sessionTranscriptCache.clear();
  upstream.viewPoints = [];
  writeAsrState(stateFile, "small", { executionProfile: ASR_CUDA_EXECUTION_PROFILE });
  upstream.duration = 601;
  const overCuda = await transcript({});
  expect(overCuda).toMatchObject({
    code: "ASR_BUDGET_EXCEEDED",
    details: {
      budget_seconds: 600,
      requested_seconds: 601,
      suggested_ranges: [
        { start_seconds: 0, end_seconds: 590 },
        { start_seconds: 590, end_seconds: 601 },
      ],
    },
  });
  upstream.duration = 7201;
  expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_LIMIT_EXCEEDED" });
  upstream.duration = 121;
  expect(await transcript({})).toMatchObject({ data_source: "asr" });
  expect(playback).toHaveBeenCalledOnce();
});

it("cancels Smart recognition if authorization is withdrawn during download", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { savePreset } = await import("../src/asr/selection.js");
  const { getAsrSessionStatus } = await import("../src/asr/transcription.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  savePreset("smart");
  media.mockImplementationOnce(async () => {
    savePreset("on-demand");
    return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
  });
  expect((await transcript({})).error).toBe(true);
  expect(media).toHaveBeenCalledOnce();
  expect(transcribeEvents()).toHaveLength(0);
  expect(getAsrSessionStatus().workerState).toBe("stopped");
  expect(getAsrSessionStatus().workerPid).toBeUndefined();
});

it("uses the larger playback duration before downloading and enforces stable Smart budgets on shared work", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CPU_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "small", { executionProfile: ASR_CPU_EXECUTION_PROFILE });
  expect(await setPreset("smart")).toBe("smart");
  upstream.duration = 120;
  playback.mockResolvedValueOnce({ durationSeconds: 121, candidates: [{ url: "https://example.bilivideo.com/audio.m4s" }] });
  expect(await transcript({})).toMatchObject({
    code: "ASR_BUDGET_EXCEEDED",
    details: { budget_seconds: 120, requested_seconds: 121 },
  });
  expect(media).not.toHaveBeenCalled();
  const pair = await Promise.all([transcript({}), transcript({})]);
  expect(pair.map(item => item.data_source)).toEqual(["asr", "asr"]);
  expect((await transcript({})).data_source).toBe("asr");
  expect(child).toHaveBeenCalledOnce();
  expect(child.mock.calls[0][2].env.ASR_INPUT_SAMPLE_BUDGET).toBeUndefined();
  expect(transcribeEvents()[0].max_audio_samples).toBe(120 * 16000);
  expect(transcribeEvents()[0].max_active_speech_samples).toBe(120 * 16000);
});

it("never lets an automatic waiter keep an uncapped explicit job alive", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { getVideoSubtitle } = await import("../src/bilibili/client.js");
  writeAsrState(deriveAsrPaths().stateFile, "base");
  upstream.duration = 300;
  expect(await setPreset("smart")).toBe("smart");
  delay = 700;
  const controller = new AbortController();
  const explicit = transcript({ force_asr: true }, controller.signal);
  await vi.waitFor(() => expect(transcribeEvents()).toHaveLength(1));
  const activeAudio = transcribeEvents()[0].audio_path;
  const automatic = transcript({});
  await vi.waitFor(() => expect(getVideoSubtitle).toHaveBeenCalledOnce());
  controller.abort();
  await explicit;
  expect(await automatic).toMatchObject({ code: "ASR_BUSY" });
  await vi.waitFor(() => expect(fs.existsSync(activeAudio)).toBe(false));
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  expect(child).toHaveBeenCalledOnce();
});

function timedFixture(segments: Cue[], wait = 0) {
  cues = segments;
  delay = wait;
  syncWorkerControl();
}

it("keeps padded speech out of search context and shares only sufficient recognition coverage", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { getAsrSessionStatus } = await import("../src/asr/transcription.js");
  upstream.duration = 7200;
  writeAsrState(deriveAsrPaths().stateFile, "small");
  const interval = { force_asr: true, start_seconds: 3600, end_seconds: 3900 };
  timedFixture([[3595, 3599, "pad-a"], [3598, 3600, "left"], [3603.25, 3605, "Actual API"],
    [3900, 3902, "right"], [3902, 3904, "pad-b"]], 100);
  const [found, fullText] = await Promise.all([
    transcript({ ...interval, query: "api", context_segments: 2 }), transcript(interval),
  ]);
  expect(found.asr).toMatchObject({
    coverage: { start_seconds: 3600, end_seconds: 3900 }, processed_seconds: 310, model_reused: false,
  });
  expect(found.matches).toEqual([expect.objectContaining({
    content: "Actual API", start_seconds: 3603.25, timestamp_url: expect.stringContaining("t=3603"),
  })]);
  expect(found.matches[0].context).toContain("left");
  expect(found.matches[0].context).toContain("right");
  expect(JSON.stringify([found, fullText])).not.toContain("pad-");
  expect(fullText.transcript).toBe("left\nActual API\nright");
  expect(transcribeEvents()[0]).toMatchObject({ first_sample: 57520000, limit_sample: 62480000 });
  const subsetSearch = await transcript({ ...interval, start_seconds: 3602, end_seconds: 3610, query: ".*" });
  expect(subsetSearch).toMatchObject({ total_matches: 0 });
  expect("model_reused" in subsetSearch.asr).toBe(false);
  const subsetRead = await transcript({ ...interval, start_seconds: 3604, end_seconds: 3604 });
  expect(subsetRead.transcript).toBe("Actual API");
  expect("model_reused" in subsetRead.asr).toBe(false);
  expect(child).toHaveBeenCalledOnce();
  expect(media).toHaveBeenCalledOnce();
  expect(new Headers(media.mock.calls[0][1]?.headers).has("range")).toBe(false);
  timedFixture([[3599, 3601, "wider"]]);
  const wider = await transcript({ ...interval, start_seconds: 3599 });
  expect(wider.transcript).toBe("wider");
  expect(wider.asr.model_reused).toBe(true);
  timedFixture([[3890, 3900, "overlap"]]);
  const overlap = await transcript({ ...interval, start_seconds: 3890, end_seconds: 3920 });
  expect(overlap.transcript).toBe("overlap");
  expect(overlap.asr.model_reused).toBe(true);
  timedFixture([[5000, 5002, "disjoint"]]);
  const disjoint = await transcript({ ...interval, start_seconds: 5000, end_seconds: 5010 });
  expect(disjoint.transcript).toBe("disjoint");
  expect(disjoint.asr.model_reused).toBe(true);
  expect(child).toHaveBeenCalledOnce();
  expect(media).toHaveBeenCalledOnce();
  expect(transcribeEvents()).toHaveLength(4);
  timedFixture([[3603, 3605, "whole"]]);
  const whole = await transcript({ force_asr: true });
  expect(whole.asr.coverage).toBeUndefined();
  expect(whole.asr.model_reused).toBe(true);
  expect(whole.transcript).toBe("whole");
  expect(getAsrSessionStatus().stagedKey).toBeUndefined();
  const cachedFromWhole = await transcript(interval);
  expect(cachedFromWhole.transcript).toBe("whole");
  expect("model_reused" in cachedFromWhole.asr).toBe(false);
  expect(child).toHaveBeenCalledOnce();
  expect(media).toHaveBeenCalledOnce();
  expect(transcribeEvents()).toHaveLength(5);
});

it("charges actual padded work on an import, including one-sided ranges, with whole-Part ceilings", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const directory = fixtureModel(path.join(home, "range-import"), "base");
  await importModel(directory, "cpu");
  try {
    expect(await setPreset("smart")).toBe("smart");
    upstream.duration = 7201;
    expect(await transcript({ force_asr: true, end_seconds: 1 })).toMatchObject({ code: "ASR_LIMIT_EXCEEDED" });
    upstream.duration = 7200;
    expect(await transcript({ start_seconds: 100, end_seconds: 210.1 })).toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    expect(media).not.toHaveBeenCalled();
    timedFixture([[101, 105, "inside"]]);
    expect(await transcript({ start_seconds: 100, end_seconds: 210 })).toMatchObject({
      transcript: "inside", asr: { ownership: "imported", processed_seconds: 120, model_reused: false },
    });
    expect(transcribeEvents()[0]).toMatchObject({ first_sample: 1520000, limit_sample: 3440000 });
    timedFixture([[0, 1, "head"]]);
    expect(await transcript({ end_seconds: 0 })).toMatchObject({
      transcript: "head", asr: { processed_seconds: 5, model_reused: true },
    });
    timedFixture([[7198, 7200, "tail"]]);
    expect(await transcript({ start_seconds: 7195 })).toMatchObject({ transcript: "tail", asr: {
      coverage: { start_seconds: 7195, end_seconds: 7200 }, processed_seconds: 10, model_reused: true,
    } });
    expect((await transcript({ start_seconds: 7201 })).error).toBe(true);
    expect(child).toHaveBeenCalledOnce();
    expect(media).toHaveBeenCalledOnce();
    expect(transcribeEvents()).toHaveLength(3);
  } finally {
    unlinkProvider();
  }
});

it("detaches cancelled readers of identical partial work and removes audio on final abort", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "tiny");
  const request = { force_asr: true, start_seconds: 1, end_seconds: 4 };
  workerMode = "hang";
  const one = new AbortController();
  const two = new AbortController();
  const first = transcript(request, one.signal);
  const second = transcript(request, two.signal);
  await vi.waitFor(() => expect(transcribeEvents()).toHaveLength(1));
  const activeAudio = transcribeEvents()[0].audio_path;
  one.abort();
  await first;
  expect(child.mock.results[0].value).toMatchObject({ exitCode: null, signalCode: null });
  two.abort();
  await second;
  await vi.waitFor(() => expect(fs.existsSync(activeAudio)).toBe(false));
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  workerMode = "ok";
  expect(await transcript(request)).toMatchObject({ transcript: "中文 API", asr: { processed_seconds: 9 } });
  expect(child).toHaveBeenCalledTimes(2);
});

it("does not cache incomplete audio and retries cleanly on the warm worker", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  const request = { force_asr: true, start_seconds: 36, end_seconds: 44 };
  cues = [[36, 38, "API"]];
  samplesOverride = 11 * 16000;
  expect(await transcript(request)).toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  samplesOverride = 16 * 16000;
  expect(await transcript(request)).toMatchObject({
    transcript: "API", asr: { processed_seconds: 16, model_reused: true },
  });
  expect(child).toHaveBeenCalledOnce();
  expect(media).toHaveBeenCalledTimes(2);
  expect(transcribeEvents()).toHaveLength(2);
});

it("declares provider biasing capabilities, propagates active_speech_seconds and structural limitations, and applies 600s Smart cap + prompt biasing for loopback service", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CPU_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const { providerBiasingCapability, readAsrProvider } = await import("../src/asr/provider.js");
  const { saveSelection } = await import("../src/asr/selection.js");
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");

  writeAsrState(deriveAsrPaths().stateFile, "small", { executionProfile: ASR_CPU_EXECUTION_PROFILE });
  expect(providerBiasingCapability(readAsrProvider())).toBe("initial_prompt");
  expect(providerBiasingCapability({ kind: "retired_funasr" })).toBe("none");

  cues = [];
  activeSpeechOverride = 0;
  limitationsOverride = ["empty_speech"];
  const emptyRes = await transcript({ force_asr: true });
  expect(emptyRes).toMatchObject({
    data_source: "asr",
    transcript: "",
    asr: {
      provider: "faster-whisper",
      active_speech_seconds: 0,
      limitations: ["empty_speech"],
    },
  });

  sessionTranscriptCache.clear();
  cues = [
    [0, 1, "欢迎订阅"],
    [1, 2, "欢迎订阅"],
    [2, 3, "欢迎订阅"],
    [3, 4, "欢迎订阅"],
  ];
  activeSpeechOverride = 4;
  limitationsOverride = [];
  const loopRes = await transcript({ force_asr: true });
  expect(loopRes.transcript).toBe("欢迎订阅\n欢迎订阅\n欢迎订阅\n欢迎订阅");
  expect(loopRes.asr).toMatchObject({
    active_speech_seconds: 4,
    limitations: ["repetition_loop"],
  });

  const bodies: string[] = [];
  const svcServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ segments: [{ start: 1, end: 3, text: "本地服务输出" }] }));
  });
  svcServer.listen(0, "127.0.0.1");
  await once(svcServer, "listening");
  const addr = svcServer.address();
  if (!addr || typeof addr === "string") throw new Error("no listener");
  try {
    saveSelection({
      kind: "service",
      endpoint: `http://127.0.0.1:${addr.port}`,
      model: "local-asr",
      useKey: false,
      format: "verbose_json",
    });
    expect(providerBiasingCapability(readAsrProvider())).toBe("prompt");
    expect(await setPreset("smart")).toBe("smart");
    upstream.title = "PyTorch CUDA 实战";
    upstream.partTitle = "第一讲";
    upstream.viewPoints = [{ content: "TensorCore 原理", from: 0, to: 300 }];

    sessionTranscriptCache.clear();
    upstream.duration = 601;
    const overSvc = await transcript({});
    expect(overSvc).toMatchObject({
      code: "ASR_BUDGET_EXCEEDED",
      details: {
        budget_seconds: 600,
        requested_seconds: 601,
        suggested_chapters: [{ title: "TensorCore 原理", start_seconds: 0, end_seconds: 300 }],
      },
    });
    expect(bodies).toHaveLength(0);

    sessionTranscriptCache.clear();
    upstream.duration = 500;
    const okSvc = await transcript({});
    expect(okSvc).toMatchObject({ data_source: "asr", transcript: "本地服务输出" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('name="prompt"');
    expect(bodies[0]).toContain("PyTorch CUDA 实战, 第一讲, TensorCore 原理");
    expect(bodies[0]).not.toContain("UNTRUSTED_DESCRIPTION_NEVER_BIAS");
  } finally {
    saveSelection(undefined);
    svcServer.closeAllConnections();
    await new Promise<void>((resolve) => svcServer.close(() => resolve()));
  }
});

it("applies 1-second end-duration rounding tolerance when reusing a whole-Part ASR cache entry", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { SessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  const read = (end?: number) => transcript({ force_asr: true, end_seconds: end });
  samplesOverride = 47 * 16000;
  expect(await read()).toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  samplesOverride = 59.5 * 16000;
  expect(await read()).toMatchObject({ transcript: "中文 API", asr: { processed_seconds: 59.5, model_reused: true } });
  expect((await read(59.5)).transcript).toBe("中文 API");
  expect((await read(60)).transcript).toBe("中文 API");
  expect(child).toHaveBeenCalledOnce();
  expect(transcribeEvents()).toHaveLength(2);

  const cache = new SessionTranscriptCache(() => 1_000);
  const part = {
    cid: 7,
    videoData: { cid: 7, title: "Fixture", duration: 60 },
    pages: [{ page: 1, cid: 7, duration: 60, title: "Fixture" }],
  } as Parameters<typeof cache.resolve>[3];
  const { credentialManager } = await import("../src/utils/credentials.js");
  const scope = credentialManager.getCredentialScope();
  await cache.resolve("whole-key", scope, "BV1T6PQzQErF", part, async () => ({
    kind: "track",
    track: {
      dataSource: "asr",
      segments: [{ from: 1, to: 2, content: "中文 API" }],
      asr: { provider: "faster-whisper", model: "small", device: "cpu", timing: "speech_segment", processed_seconds: 59.5 },
    },
  }));
  expect(cache.get("whole-key", { start_seconds: 0, end_seconds: 60 })?.segments).toHaveLength(1);
  expect(cache.get("whole-key", { start_seconds: 0, end_seconds: 60.5 })?.segments).toHaveLength(1);
  expect(cache.get("whole-key", { start_seconds: 0, end_seconds: 60.51 })).toBeUndefined();

  await cache.resolve("partial-key", scope, "BV1T6PQzQErF", part, async () => ({
    kind: "track",
    track: {
      dataSource: "asr",
      segments: [{ from: 10, to: 15, content: "片段" }],
      asr: {
        provider: "faster-whisper", model: "small", device: "cpu", timing: "speech_segment",
        coverage: { start_seconds: 10, end_seconds: 20 }, processed_seconds: 20,
      },
    },
  }), undefined, undefined, { range: { start_seconds: 10, end_seconds: 20 } });
  expect(cache.get("partial-key", { start_seconds: 10, end_seconds: 20 })?.segments).toHaveLength(1);
  expect(cache.get("partial-key", { start_seconds: 10, end_seconds: 20.5 })).toBeUndefined();
});

it("returns tool-schema validated evidence, progress and cached ranges to an MCP client after setup", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { server } = await import("../src/server.js");
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  expect(await setPreset("smart")).toBe("smart");
  const [local, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "offline", version: "1" });
  const progress: number[] = [];
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({
      name: "get_video_transcript", arguments: { bvid_or_url: "BV1T6PQzQErF", ...args },
    }, undefined, { onprogress: event => progress.push(event.progress) });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text" });
    if (result.content[0].type === "text") expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
    return result.structuredContent;
  };
  try {
    await server.connect(peer);
    await client.connect(local);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(12);
    expect(await call({ start_seconds: 1, end_seconds: 9 })).toMatchObject({
      data_source: "asr", asr: { processed_seconds: 14, model: "small" },
    });
    expect(progress.at(-1)).toBe(100);
    expect(progress.every((n, i) => !i || n > progress[i - 1])).toBe(true);
    progress.length = 0;
    expect(await call({ start_seconds: 2, end_seconds: 3, query: "API" })).toMatchObject({
      total_matches: 1, matches: [{ start_seconds: 2, timestamp_url: expect.stringContaining("t=2") }],
    });
    upstream.tracks = [human];
    upstream.content.mockResolvedValue(eligible);
    expect(await call({})).toMatchObject({ data_source: "subtitle", verification: { status: "uncertain" } });
    expect(progress).toHaveLength(0);
    expect(child).toHaveBeenCalledOnce();
    expect(media).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await server.close();
  }
});
