import fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { modelFixtureBody, modelFixtureManifest } from "./fixtures/asr-model.js";

vi.mock("../src/asr/nano-manifest.js", async () => {
  const { createHash } = await import("node:crypto");
  return {
    nanoFiles: ["model.pt", "config.yaml", "Qwen3-0.6B/config.json"].map(name => ({
      name, size: name.length, sha256: createHash("sha256").update(name).digest("hex"),
    })),
  };
});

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
  duration: 60, tracks: [] as { lan: string; subtitle_url: string }[], content: vi.fn(), loggedIn: true,
}));
vi.mock("../src/bilibili/client.js", () => ({
  resolvePartCid: async () => ({
    cid: 7, videoData: { cid: 7, title: "Fixture", duration: upstream.duration },
    pages: [{ page: 1, cid: 7, duration: upstream.duration, title: "Fixture" }],
  }),
  matchPartIdentity: () => ({ page: 1, title: "Fixture" }),
  getVideoSubtitle: vi.fn(async () => ({ subtitle: { subtitles: upstream.tracks } })),
  getSubtitleContent: upstream.content,
  checkLoginStatus: async () => ({ isLogin: upstream.loggedIn }),
}));

vi.mock("../src/asr/installer.js", async (original) => ({
  ...await original<typeof import("../src/asr/installer.js")>(),
  detectedNvidia: vi.fn(() => false),
  runAsrPreflight: vi.fn(async () => ({ ok: false, reason: "fixture", suggestion: "fixture" })),
  verifyInstalledDeviceReadiness: vi.fn(async () => ({ executionProfile: { device: "cpu", computeType: "int8" } })),
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-provider-"));
const launched: string[] = [];
let command = "";
type Cue = [number, number, string];
const standard: Cue[] = [[2, 4, "中文 API"]];
let cues = standard;
let delay = 0;
function output(samples: number, rows = cues) {
  return [
    { type: "meta", language: "zh" },
    ...rows.map(([start, end, text]) => ({ type: "segment", start, end, text })),
    { type: "done", count: rows.length, samples },
  ].map(item => JSON.stringify(item)).join("\n") + "\n";
}
const success = output(60 * 16000);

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
  playback.mockResolvedValue({ candidates: [{
    url: "https://example.bilivideo.com/audio.m4s", mimeType: "audio/mp4", bandwidth: 64_000, representationId: 30216,
  }] });
  media.mockImplementation(async () => new Response(new Uint8Array([1, 2]), {
    headers: { "Content-Type": "audio/mp4" },
  }));
  child.mockImplementation((_exe, args, options) => {
    launched.push(args[4]);
    if (args[7] !== "probe") expect(fs.statSync(args[4]).size).toBe(2);
    const samples = args.length === 10 ? Number(args[8]) - Number(args[7]) : Math.round(upstream.duration * 16000);
    const response = args[7] === "probe" ? output(16000, []) : output(samples);
    const write = "setTimeout(() => process.stdout.write(" + JSON.stringify(response) + "), " + delay + ")";
    return spawn(process.execPath, ["-e", command || write], options);
  });
});

afterEach(async () => {
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  fs.rmSync(deriveAsrPaths().root + ".policy.json", { force: true });
  upstream.duration = 60;
  upstream.loggedIn = true;
  upstream.tracks = [];
  upstream.content.mockReset();
  command = "";
  cues = standard;
  delay = 0;
  const remaining = launched.filter((file) => fs.existsSync(path.dirname(file)));
  launched.length = 0;
  vi.clearAllMocks();
  expect(remaining).toEqual([]);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function transcript(args: Record<string, unknown>, signal?: AbortSignal, name = "get_video_transcript") {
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
      data_source: "asr", asr: { provider: "faster-whisper", model, device, timing: "speech_segment" },
      matches: [{ start_seconds: 2, end_seconds: 4, timestamp_url: expect.stringContaining("t=2") }],
    });
    expect((await transcript({ fallback_to_asr: true })).asr).toEqual(result.asr);
  }
  expect(child.mock.calls.map(([, args]) => args.slice(5, 7))).toEqual([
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
  ["process.stdout.write('broken')", "ASR_OUTPUT_INVALID"],
  ["process.exit(2)", "ASR_TRANSCRIPTION_FAILED"],
])("cleans a failed child and allows a retry after %s", async (script, code) => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "tiny");
  command = script;
  expect(await transcript({ force_asr: true })).toMatchObject({ code });
  expect(fs.existsSync(launched[0])).toBe(false);
  command = "";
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
  command = "setTimeout(() => process.exit(1), 3000)";
  const a = new AbortController();
  const b = new AbortController();
  const first = transcript({ force_asr: true }, a.signal);
  const second = transcript({ force_asr: true }, b.signal);
  await vi.waitFor(() => expect(child).toHaveBeenCalledOnce());
  a.abort();
  await first;
  expect(child.mock.results[0].value).toMatchObject({ exitCode: null, signalCode: null });
  b.abort();
  await second;
  await vi.waitFor(() => expect(fs.existsSync(launched[0])).toBe(false));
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
  command = "setTimeout(() => process.stdout.write(" + JSON.stringify(success) + "), 300)";
  const first = transcript({ force_asr: true });
  await vi.waitFor(() => expect(child).toHaveBeenCalledOnce());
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
    expect(child.mock.calls[0][1][3]).toBe(directory);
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
  const good = fixtureModel(path.join(home, "good"), "base");
  await importModel(good, "cpu");
  const bad = fixtureModel(path.join(home, "bad"), "tiny");
  const bin = path.join(bad, "model.bin");
  fs.writeFileSync(bin, "x".repeat(fs.statSync(bin).size));
  await expect(importModel(bad, "cpu")).rejects.toThrow();
  fs.renameSync(bin, path.join(bad, "model.pt"));
  await expect(importModel(bad, "cpu")).rejects.toThrow();
  const link = path.join(home, "alias");
  fs.symlinkSync(good, link, "junction");
  await expect(importModel(link, "cpu")).rejects.toThrow();
  expect(verifyInstalledDeviceReadiness).toHaveBeenCalledOnce();
  vi.mocked(verifyInstalledDeviceReadiness).mockRejectedValueOnce(new Error("probe failed"));
  await expect(importModel(fixtureModel(path.join(home, "other"), "tiny"), "cpu")).rejects.toThrow();
  expect(buildDoctorStatus().asr).toMatchObject({ model: "base", ownership: "imported" });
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
  const directory = fixtureModel(path.join(home, "menu-model"), "base");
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

it("rejects directory escapes and invalid local associations without running discovered code", async () => {
  const { readSelection, localPath } = await import("../src/asr/selection.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { discoverModels } = await import("../src/asr/management.js");
  const paths = deriveAsrPaths();
  const file = paths.root + ".local.json";
  const model = fixtureModel(path.join(home, "scan"), "base");
  fs.writeFileSync(path.join(model, "preprocessor_config.json"), "{}");
  expect(await discoverModels(model)).toEqual([]);
  expect(child).not.toHaveBeenCalled();
  try {
    fc.assert(fc.property(fc.string({ maxLength: 40 }), (name) => {
      for (const directory of ["//share/" + name, home + "/../" + name, home + "/\0" + name]) {
        expect(localPath(directory)).toBe(false);
        fs.writeFileSync(file, JSON.stringify({ kind: "import", model: "base", device: "cpu", directory }));
        expect(readSelection(paths)?.kind).toBe("invalid");
      }
    }), { numRuns: 15 });
  } finally {
    fs.rmSync(file, { force: true });
  }
});

it.each(["import", "nano"])("invalidates a cached transcript after same-size weight changes (%s)", async kind => {
  const { importModel, connectNano, unlinkProvider } = await import("../src/asr/management.js");
  const nano = nanoFixture();
  const dir = kind === "import" ? fixtureModel(path.join(home, "changed-cached"), "base") : nano.directory;
  if (kind === "import") await importModel(dir, "cpu");
  else await connectNano(nano);
  try {
    expect(await transcript({ force_asr: true })).toMatchObject({ transcript: "中文 API" });
    const file = path.join(dir, kind === "import" ? "model.bin" : "model.pt");
    fs.writeFileSync(file, "x".repeat(fs.statSync(file).size));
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
    fs.writeFileSync(file, "x".repeat(fs.statSync(file).size));
    expect(await transcript({ force_asr: true })).toMatchObject({ error: true, code: "ASR_NOT_READY" });
    expect(playback).not.toHaveBeenCalled();
  } finally {
    unlinkProvider();
  }
});

function nanoFixture() {
  const root = path.join(home, "existing");
  const python = path.join(root, process.platform === "win32" ? "python.exe" : "python3");
  const directory = path.join(root, "nano");
  fs.mkdirSync(path.join(directory, "Qwen3-0.6B"), { recursive: true });
  fs.writeFileSync(python, Buffer.from(process.platform === "win32" ? "4d5a0000" : "7f454c46", "hex"));
  for (const name of ["model.pt", "config.yaml", "Qwen3-0.6B/config.json"]) {
    fs.writeFileSync(path.join(directory, name), name);
  }
  return { python, directory, kind: "funasr", device: "cpu" } as const;
}

it("probes original Nano, isolates credentials and preserves an external installation on disconnect", async () => {
  const { connectNano, testProvider, unlinkProvider } = await import("../src/asr/management.js");
  const { activeAsrSummary } = await import("../src/asr/provider.js");
  const config = nanoFixture();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  const secret = "fixture-private-value";
  process.env.BILIBILI_SESSDATA = secret;
  try {
    await connectNano(config);
    expect(activeAsrSummary()).toMatchObject({ model: "Fun-ASR-Nano-2512", ownership: "user", status: "ready" });
    expect(child).toHaveBeenCalledOnce();
    await testProvider();
    expect(child).toHaveBeenCalledTimes(2);
    await expect(transcript({ force_asr: true, query: "API" })).resolves.toMatchObject({ code: "ASR_TIMING_UNSUPPORTED" });
    expect(playback).not.toHaveBeenCalled();
    const result = await transcript({ force_asr: true });
    expect(result).toMatchObject({
      data_source: "asr", transcript: "中文 API",
      asr: { provider: "funasr", model: "Fun-ASR-Nano-2512", timing: "fixed_window", window_seconds: 30 },
    });
    expect(JSON.stringify(result)).not.toContain(config.directory);
    for (const args of [{ include_timestamps: true }, { start_seconds: 3 }, { query: "API" }]) {
      expect(await transcript({ force_asr: true, ...args })).toMatchObject({ code: "ASR_TIMING_UNSUPPORTED" });
    }
    expect(playback).toHaveBeenCalledOnce();
    expect(child).toHaveBeenCalledTimes(3);
    for (const [exe, args, opts] of child.mock.calls) {
      expect(exe).toBe(config.python);
      expect(args.slice(0, 2)).toEqual(["-IB", "-c"]);
      expect(args[2]).toContain("trust_remote_code=False");
      expect(args[2]).toContain("disable_update=True");
      expect(args[2]).toContain("MEMORY_LIMIT");
      expect(args[2]).not.toContain("pip install");
      expect(args[3]).toBe(config.directory);
      expect(opts.shell).toBe(false);
      expect(opts.env.HF_HUB_OFFLINE).toBe("1");
      expect(JSON.stringify(opts)).not.toContain(secret);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    delete process.env.BILIBILI_SESSDATA;
    unlinkProvider();
  }
  expect(fs.readFileSync(config.python).toString("hex")).toBe(process.platform === "win32" ? "4d5a0000" : "7f454c46");
  expect(fs.readFileSync(path.join(config.directory, "model.pt"), "utf8")).toBe("model.pt");
});

it("rejects injected commands, ONNX substitutions, changed weights and broken Nano dependencies", async () => {
  const { connectNano } = await import("../src/asr/management.js");
  const { providerIdentity, readAsrProvider } = await import("../src/asr/provider.js");
  const before = providerIdentity(readAsrProvider());
  const config = nanoFixture();
  for (const python of [config.python + " -c x", config.python + ".cmd", "python"]) {
    await expect(connectNano({ ...config, python })).rejects.toThrow();
  }
  const pt = path.join(config.directory, "model.pt");
  fs.renameSync(pt, pt + ".onnx");
  await expect(connectNano(config)).rejects.toThrow();
  fs.writeFileSync(pt, "modified");
  await expect(connectNano(config)).rejects.toThrow();
  expect(child).not.toHaveBeenCalled();
  fs.writeFileSync(pt, "model.pt");
  for (const invalid of ["process.exit(41)", "process.stdout.write('bad output')"]) {
    command = invalid;
    await expect(connectNano(config)).rejects.toThrow(/FunASR/);
    expect(providerIdentity(readAsrProvider())).toBe(before);
  }
});

it("cancels a Nano child, removes scratch files and never commits invalid results", async () => {
  const { connectNano, unlinkProvider } = await import("../src/asr/management.js");
  const { transcribeVideoPart } = await import("../src/asr/transcription.js");
  await connectNano(nanoFixture());
  try {
    command = "setInterval(() => {}, 10000)";
    const controller = new AbortController();
    const operation = transcribeVideoPart({ bvid: "BV1T6PQzQErF", cid: 7, durationSeconds: 12 }, {}, controller.signal);
    await vi.waitFor(() => expect(child).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    command = "process.stdout.write('malformed')";
    expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    command = "";
    expect((await transcript({ force_asr: true })).transcript).toBe("中文 API");
  } finally {
    unlinkProvider();
  }
});

it("requires an explicit trust confirmation for Nano and gives actionable local failure guidance", async () => {
  const { manageAsr } = await import("../src/cli-asr.js");
  const { activeAsrSummary } = await import("../src/asr/provider.js");
  const { unlinkProvider } = await import("../src/asr/management.js");
  const { python, directory } = nanoFixture();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const run = (...answers: string[]) => manageAsr(async () => answers.shift() ?? "", "auto");
  try {
    await run("nano", python, directory, "cuda", "n");
    expect(child).not.toHaveBeenCalled();
    command = "process.exit(41)";
    await expect(run("nano", python, directory, "cuda", "y")).rejects.toThrow();
    expect(error.mock.calls.flat().join(" ")).toContain("PyAV");
    command = "";
    await run("nano", python, directory, "cuda", "y");
    expect(activeAsrSummary()).toMatchObject({ provider: "funasr", device: "cuda", timing: "fixed_window" });
    await run("doctor");
    expect(log.mock.calls.flat().join(" ")).toContain("30 秒");
    expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain("existing");
  } finally {
    log.mockRestore();
    error.mockRestore();
    unlinkProvider();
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
  const { stateFile } = deriveAsrPaths();
  const select = (model: "tiny" | "base") => writeAsrState(stateFile, model, { executionProfile: ASR_CPU_EXECUTION_PROFILE });
  select("tiny");
  media.mockImplementationOnce(async () => {
    select("base");
    return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
  });
  expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
  expect(child).not.toHaveBeenCalled();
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
  const { setupCredentials } = await import("../src/cli.js");
  const { readSelection } = await import("../src/asr/selection.js");
  const { deriveAsrPaths } = await import("../src/asr/state.js");
  const { python, directory } = nanoFixture();
  const answers = ["m", "nano", python, directory, "cpu", "y"];
  const originalTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const exit = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const count = process.listenerCount("SIGINT");
  try {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    command = "setTimeout(() => process.stdout.write(" + JSON.stringify(success) + "), 600)";
    const done = setupCredentials(undefined, undefined, async () => answers.shift() ?? "", { asr: true });
    await vi.waitFor(() => expect(child).toHaveBeenCalledOnce());
    process.emit("SIGINT");
    await done;
    expect(readSelection(deriveAsrPaths())).toBeUndefined();
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(count);
  } finally {
    const { unlinkProvider } = await import("../src/asr/management.js");
    unlinkProvider();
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

it("checks imported assets for same-size replacements during download", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const dir = fixtureModel(path.join(home, "replaced"), "base");
  await importModel(dir, "cpu");
  try {
    media.mockImplementationOnce(async () => {
      const model = path.join(dir, "model.bin");
      fs.writeFileSync(model, "x".repeat(fs.statSync(model).size));
      return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
    });
    expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_NOT_READY" });
    expect(child).not.toHaveBeenCalled();
  } finally {
    unlinkProvider();
  }
});

it("isolates Mandarin small, exposes its speech links and rejects unsupported local profiles", async () => {
  const { writeAsrState, readAsrState, deriveAsrPaths } = await import("../src/asr/state.js");
  const { buildDoctorStatus } = await import("../src/cli.js");
  const { stateFile } = deriveAsrPaths();
  writeAsrState(stateFile, "small");
  expect((await transcript({ force_asr: true })).asr.profile).toBeUndefined();
  writeAsrState(stateFile, "small", { profile: "mandarin" });
  const saved = fs.readFileSync(stateFile, "utf8");
  expect(buildDoctorStatus().asr).toMatchObject({ model: "small", status: "ready", profile: "mandarin" });
  expect(fs.readFileSync(stateFile, "utf8")).toBe(saved);
  expect(child).toHaveBeenCalledOnce();
  const found = await transcript({ force_asr: true, query: "API" });
  expect(found.asr).toMatchObject({ profile: "mandarin", timing: "speech_segment", model: "small" });
  expect(found.matches[0].timestamp_url).toContain("t=2");
  expect(child.mock.calls[1][1][2]).toContain('language="zh"');
  expect(child.mock.calls[1][1][2]).toContain('protocol_whitelist');
  expect(media).toHaveBeenCalledTimes(2);
  expect(() => writeAsrState(stateFile, "tiny", { profile: "mandarin" })).toThrow();
  for (const profile of [null, "remote", {}, true]) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(saved), profile }));
    expect(readAsrState(stateFile).kind).toBe("incomplete");
  }
  writeAsrState(stateFile, "small");
});

it("keeps Mandarin repair intent and includes speech detection in a managed reprobe", async () => {
  const { readAsrState, writeAsrState, deriveAsrPaths } = await import("../src/asr/state.js");
  const { testProvider } = await import("../src/asr/management.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const paths = deriveAsrPaths();
  fixtureModel(paths.model, "small");
  writeAsrState(paths.stateFile, "small", { profile: "mandarin" });
  const file = path.join(paths.model, "model.bin");
  fs.unlinkSync(file);
  const missing = readAsrState(paths.stateFile);
  fixtureModel(paths.model, "small");
  expect.soft(missing).toMatchObject({ kind: "incomplete", modelKey: "small", profile: "mandarin" });
  await testProvider(true);
  expect(verifyInstalledDeviceReadiness).toHaveBeenCalledWith(paths, "cpu", undefined, undefined, "mandarin");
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

it("requires explicit opt-in through setup and respects refusal even with a cached ASR track", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { getVideoSubtitle } = await import("../src/bilibili/client.js");
  writeAsrState(deriveAsrPaths().stateFile, "tiny");
  expect(await setPreset("smart", "n")).toBe("on-demand");
  expect(await transcript({})).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await setPreset("smart")).toBe("smart");
  expect(playback).not.toHaveBeenCalled();
  expect(await transcript({})).toMatchObject({ data_source: "asr" });
  expect(await transcript({ fallback_to_asr: false })).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await transcript({ fallback_to_asr: false, fallback_to_description: true })).toMatchObject({ data_source: "description" });
  expect(await transcript({ fallback_to_asr: false, fallback_to_description: true, query: "API" })).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await setPreset("local-first")).toBe("local-first");
  vi.mocked(getVideoSubtitle).mockClear();
  expect(await transcript({})).toMatchObject({ data_source: "asr" });
  expect(await transcript({ force_asr: true, fallback_to_asr: false })).toMatchObject({ data_source: "asr" });
  expect(getVideoSubtitle).not.toHaveBeenCalled();
  expect(await transcript({ fallback_to_asr: false })).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(await transcript({}, undefined, "get_video_info")).toMatchObject({ data_source: "description" });
  expect(await setPreset("on-demand")).toBe("on-demand");
  expect(await transcript({})).toMatchObject({ code: "SUBTITLE_UNAVAILABLE" });
  expect(child).toHaveBeenCalledOnce();
});

it("rechecks Smart subtitles before an ASR cache hit and never expands uncertainty or empty matches", async () => {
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
  expect(await setPreset("local-first")).toBe("local-first");
  expect(await transcript({ force_asr: false })).toMatchObject({ data_source: "subtitle" });
  expect(await transcript({ fallback_to_asr: true })).toMatchObject({ data_source: "subtitle" });
  expect(await transcript({})).toMatchObject({ data_source: "asr" });
  expect(playback).toHaveBeenCalledOnce();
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

it("blocks excess automatic work before migration, audio or temp files and retains hard caps for force", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CUDA_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const { verifyInstalledDeviceReadiness } = await import("../src/asr/installer.js");
  const { stateFile } = deriveAsrPaths();
  fs.rmSync(stateFile, { force: true });
  upstream.duration = 121;
  expect(await setPreset("local-first")).toBe("local-first");
  expect(await transcript({})).toMatchObject({ code: "ASR_NOT_READY" });
  writeAsrState(stateFile, "small", { executionProfile: ASR_CUDA_EXECUTION_PROFILE, profile: "mandarin" });
  const over = await transcript({});
  expect(over).toMatchObject({ code: "ASR_BUDGET_EXCEEDED", user_action_required: true });
  for (const hint of ["force_asr", "start_seconds", "get_video_info"]) expect(over.next_steps_zh.join(" ")).toContain(hint);
  expect(playback).not.toHaveBeenCalled();
  expect(verifyInstalledDeviceReadiness).not.toHaveBeenCalled();
  expect(child).not.toHaveBeenCalled();
  upstream.duration = 7201;
  expect(await transcript({ force_asr: true })).toMatchObject({ code: "ASR_LIMIT_EXCEEDED" });
  upstream.duration = 121;
  expect(await transcript({ fallback_to_asr: true })).toMatchObject({ data_source: "asr" });
  expect(playback).toHaveBeenCalledOnce();
});

it("cancels Smart recognition if authorization is withdrawn during download", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { savePreset } = await import("../src/asr/selection.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  savePreset("smart");
  media.mockImplementationOnce(async () => {
    savePreset("on-demand");
    return new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mp4" } });
  });
  expect((await transcript({})).error).toBe(true);
  expect(media).toHaveBeenCalledOnce();
  expect(child).not.toHaveBeenCalled();
});

it("uses the larger playback duration before downloading and records only successful, shared work", async () => {
  const { deriveAsrPaths, writeAsrState, ASR_CUDA_EXECUTION_PROFILE } = await import("../src/asr/state.js");
  const { RecognitionBudget } = await import("../src/asr/policy.js");
  const record = vi.spyOn(RecognitionBudget.prototype, "record");
  try {
    writeAsrState(deriveAsrPaths().stateFile, "small", { profile: "mandarin", executionProfile: ASR_CUDA_EXECUTION_PROFILE });
    expect(await setPreset("smart")).toBe("smart");
    upstream.duration = 120;
    playback.mockResolvedValueOnce({ durationSeconds: 121, candidates: [{ url: "https://example.bilivideo.com/audio.m4s" }] });
    expect(await transcript({})).toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    expect(media).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    const pair = await Promise.all([transcript({}), transcript({})]);
    expect(pair.map(item => item.data_source)).toEqual(["asr", "asr"]);
    expect((await transcript({})).data_source).toBe("asr");
    expect(child).toHaveBeenCalledOnce();
    expect(child.mock.calls[0][2].env.ASR_INPUT_SAMPLE_BUDGET).toBe(String(120 * 16000));
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^[0-9a-f]{64}$/), 120, expect.any(Number));
  } finally {
    record.mockRestore();
  }
});

it("never lets an automatic waiter keep an uncapped explicit job alive", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { getVideoSubtitle } = await import("../src/bilibili/client.js");
  writeAsrState(deriveAsrPaths().stateFile, "base");
  upstream.duration = 300;
  expect(await setPreset("smart")).toBe("smart");
  command = "setTimeout(() => process.stdout.write(" + JSON.stringify(success) + "), 700)";
  const controller = new AbortController();
  const explicit = transcript({ force_asr: true }, controller.signal);
  await vi.waitFor(() => expect(child).toHaveBeenCalledOnce());
  const automatic = transcript({});
  await vi.waitFor(() => expect(getVideoSubtitle).toHaveBeenCalledOnce());
  controller.abort();
  await explicit;
  expect(await automatic).toMatchObject({ code: "ASR_BUSY" });
  await vi.waitFor(() => expect(fs.existsSync(launched[0])).toBe(false));
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  expect(child).toHaveBeenCalledOnce();
});

function timedFixture(segments: Cue[], wait = 0) {
  cues = segments;
  delay = wait;
}

it("keeps padded speech out of search context and shares only sufficient recognition coverage", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { RecognitionBudget } = await import("../src/asr/policy.js");
  const sample = vi.spyOn(RecognitionBudget.prototype, "record");
  upstream.duration = 7200;
  writeAsrState(deriveAsrPaths().stateFile, "small", { profile: "mandarin" });
  const interval = { force_asr: true, start_seconds: 3600, end_seconds: 3900 };
  try {
    timedFixture([[3595, 3599, "pad-a"], [3598, 3600, "left"], [3603.25, 3605, "Actual API"],
      [3900, 3902, "right"], [3902, 3904, "pad-b"]], 100);
    const [found, fullText] = await Promise.all([
      transcript({ ...interval, query: "api", context_segments: 2 }), transcript(interval),
    ]);
    expect(found.asr).toMatchObject({
      coverage: { start_seconds: 3600, end_seconds: 3900 }, processed_seconds: 310,
    });
    expect(found.matches).toEqual([expect.objectContaining({
      content: "Actual API", start_seconds: 3603.25, timestamp_url: expect.stringContaining("t=3603"),
    })]);
    expect(found.matches[0].context).toContain("left");
    expect(found.matches[0].context).toContain("right");
    expect(JSON.stringify([found, fullText])).not.toContain("pad-");
    expect(fullText.transcript).toBe("left\nActual API\nright");
    expect(child.mock.calls[0][1].slice(-3)).toEqual(["57520000", "62480000", "mandarin"]);
    expect(sample).toHaveBeenCalledExactlyOnceWith(expect.any(String), 310, expect.any(Number));
    expect(await transcript({ ...interval, start_seconds: 3602, end_seconds: 3610, query: ".*" })).toMatchObject({ total_matches: 0 });
    expect((await transcript({ ...interval, start_seconds: 3604, end_seconds: 3604 })).transcript).toBe("Actual API");
    expect(child).toHaveBeenCalledOnce();
    expect(media).toHaveBeenCalledOnce();
    expect(new Headers(media.mock.calls[0][1]?.headers).has("range")).toBe(false);
    timedFixture([[3599, 3601, "wider"]]);
    expect((await transcript({ ...interval, start_seconds: 3599 })).transcript).toBe("wider");
    timedFixture([[3890, 3900, "overlap"]]);
    expect((await transcript({ ...interval, start_seconds: 3890, end_seconds: 3920 })).transcript).toBe("overlap");
    timedFixture([[5000, 5002, "disjoint"]]);
    expect((await transcript({ ...interval, start_seconds: 5000, end_seconds: 5010 })).transcript).toBe("disjoint");
    expect(child).toHaveBeenCalledTimes(4);
    timedFixture([[3603, 3605, "whole"]]);
    const whole = await transcript({ force_asr: true });
    expect(whole.asr.coverage).toBeUndefined();
    expect(whole.transcript).toBe("whole");
    expect((await transcript(interval)).transcript).toBe("whole");
    expect(child).toHaveBeenCalledTimes(5);
  } finally {
    sample.mockRestore();
  }
});

it("charges actual padded work on an import, including one-sided ranges, with whole-Part ceilings", async () => {
  const { importModel, unlinkProvider } = await import("../src/asr/management.js");
  const directory = fixtureModel(path.join(home, "range-import"), "base");
  await importModel(directory, "cpu");
  try {
    expect(await setPreset("local-first")).toBe("local-first");
    upstream.duration = 7201;
    expect(await transcript({ force_asr: true, end_seconds: 1 })).toMatchObject({ code: "ASR_LIMIT_EXCEEDED" });
    upstream.duration = 7200;
    expect(await transcript({ start_seconds: 100, end_seconds: 210.1 })).toMatchObject({ code: "ASR_BUDGET_EXCEEDED" });
    expect(media).not.toHaveBeenCalled();
    timedFixture([[101, 105, "inside"]]);
    expect(await transcript({ start_seconds: 100, end_seconds: 210 })).toMatchObject({
      transcript: "inside", asr: { ownership: "imported", processed_seconds: 120 },
    });
    expect(child.mock.calls[0][1].slice(-3)).toEqual(["1520000", "3440000", "auto"]);
    timedFixture([[0, 1, "head"]]);
    expect(await transcript({ end_seconds: 0 })).toMatchObject({ transcript: "head", asr: { processed_seconds: 5 } });
    timedFixture([[7198, 7200, "tail"]]);
    expect(await transcript({ start_seconds: 7195 })).toMatchObject({ transcript: "tail", asr: {
      coverage: { start_seconds: 7195, end_seconds: 7200 }, processed_seconds: 10,
    } });
    expect((await transcript({ start_seconds: 7201 })).error).toBe(true);
    expect(child).toHaveBeenCalledTimes(3);
  } finally {
    unlinkProvider();
  }
});

it("detaches cancelled readers of identical partial work and removes audio on final abort", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "tiny");
  const request = { force_asr: true, start_seconds: 1, end_seconds: 4 };
  command = "setTimeout(() => process.exit(1), 3000)";
  const one = new AbortController();
  const two = new AbortController();
  const first = transcript(request, one.signal);
  const second = transcript(request, two.signal);
  await vi.waitFor(() => expect(child).toHaveBeenCalledOnce());
  one.abort();
  await first;
  expect(child.mock.results[0].value).toMatchObject({ exitCode: null, signalCode: null });
  two.abort();
  await second;
  await vi.waitFor(() => expect(fs.existsSync(launched[0])).toBe(false));
  expect(child.mock.results[0].value.signalCode).toBe("SIGKILL");
  command = "";
  expect(await transcript(request)).toMatchObject({ transcript: "中文 API", asr: { processed_seconds: 9 } });
  expect(child).toHaveBeenCalledTimes(2);
});

it("does not cache incomplete audio and calibrates a retry from the samples actually recognized", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  const { RecognitionBudget } = await import("../src/asr/policy.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  const record = vi.spyOn(RecognitionBudget.prototype, "record");
  try {
    const request = { force_asr: true, start_seconds: 36, end_seconds: 44 };
    cues = [[36, 38, "API"]];
    command = "process.stdout.write(" + JSON.stringify(output(11 * 16000)) + ")";
    expect(await transcript(request)).toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
    expect(record).not.toHaveBeenCalled();
    command = "process.stdout.write(" + JSON.stringify(output(16 * 16000)) + ")";
    expect(await transcript(request)).toMatchObject({ transcript: "API", asr: { processed_seconds: 16 } });
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.any(String), 16, expect.any(Number));
    expect(child).toHaveBeenCalledTimes(2);
  } finally {
    record.mockRestore();
  }
});

it("limits reuse of a whole Part to actual audio even when its metadata rounds up", async () => {
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "small");
  const read = (end?: number) => transcript({ force_asr: true, end_seconds: end });
  command = "process.stdout.write(" + JSON.stringify(output(47 * 16000)) + ")";
  expect(await read()).toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  command = "process.stdout.write(" + JSON.stringify(output(59.5 * 16000)) + ")";
  expect(await read()).toMatchObject({ transcript: "中文 API", asr: { processed_seconds: 59.5 } });
  expect((await read(59.5)).transcript).toBe("中文 API");
  expect(child).toHaveBeenCalledTimes(2);
  expect(await read(60)).toMatchObject({ code: "ASR_AUDIO_UNAVAILABLE" });
  expect(child).toHaveBeenCalledTimes(3);
});

it("returns tool-schema validated evidence, progress and cached ranges to an MCP client after setup", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { server } = await import("../src/server.js");
  const { deriveAsrPaths, writeAsrState } = await import("../src/asr/state.js");
  writeAsrState(deriveAsrPaths().stateFile, "small", { profile: "mandarin" });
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
      data_source: "asr", asr: { processed_seconds: 14, profile: "mandarin" },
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
