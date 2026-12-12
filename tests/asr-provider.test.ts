import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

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
vi.mock("../src/bilibili/client.js", () => ({
  resolvePartCid: async () => ({
    cid: 7, videoData: { cid: 7, title: "Fixture", duration: 60 },
    pages: [{ page: 1, cid: 7, duration: 60, title: "Fixture" }],
  }),
  matchPartIdentity: () => ({ page: 1, title: "Fixture" }),
  getVideoSubtitle: vi.fn(async () => ({ subtitle: { subtitles: [] } })),
  checkLoginStatus: async () => ({ isLogin: true }),
}));

vi.mock("../src/asr/installer.js", async (original) => ({
  ...await original<typeof import("../src/asr/installer.js")>(),
  verifyInstalledDeviceReadiness: vi.fn(async () => ({ executionProfile: { device: "cpu", computeType: "int8" } })),
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-provider-"));
const launched: string[] = [];
let command = "";
const success = [
  { type: "meta", language: "zh" },
  { type: "segment", start: 2, end: 4, text: "中文 API" },
  { type: "done", count: 1 },
].map((row) => JSON.stringify(row)).join("\n") + "\n";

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
    expect(fs.statSync(args[4]).size).toBe(2);
    return spawn(process.execPath, ["-e", command || "process.stdout.write(" + JSON.stringify(success) + ")"], options);
  });
});

afterEach(async () => {
  const { sessionTranscriptCache } = await import("../src/bilibili/session-transcript-cache.js");
  sessionTranscriptCache.clear();
  command = "";
  expect(launched.filter((file) => fs.existsSync(path.dirname(file)))).toEqual([]);
  launched.length = 0;
  vi.clearAllMocks();
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function transcript(args: Record<string, unknown>, signal?: AbortSignal) {
  const { getMcpHandler } = await import("./helpers/mcp.js");
  const handle = getMcpHandler<unknown, {
    content: { text: string }[]; structuredContent?: unknown; isError?: boolean;
  }>("tools/call");
  const result = await handle({
    method: "tools/call",
    params: { name: "get_video_transcript", arguments: { bvid_or_url: "BV1T6PQzQErF", ...args } },
  }, { signal });
  const json = JSON.parse(result.content[0].text);
  if (!result.isError) expect(result.structuredContent).toEqual(json);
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
  expect(child.mock.results[0].value.killed).toBe(false);
  b.abort();
  await second;
  await vi.waitFor(() => expect(fs.existsSync(launched[0])).toBe(false));
  expect(child.mock.results[0].value.killed).toBe(true);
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
  expect(child.mock.results[0].value.killed).toBe(true);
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
