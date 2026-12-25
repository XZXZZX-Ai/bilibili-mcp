import type { ProgressNotification } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/security/pinned-https.js", async original => ({
  ...await original<typeof import("../src/security/pinned-https.js")>(),
  pinnedB23Fetch: vi.fn(),
}));

const { transcribe } = vi.hoisted(() => ({ transcribe: vi.fn() }));
vi.mock("../src/asr/provider.js", async (original) => ({
  ...await original<typeof import("../src/asr/provider.js")>(),
  readAsrProvider: () => ({ kind: "faster-whisper", state: { kind: "ready", modelKey: "tiny" } }),
}));
vi.mock("../src/asr/transcription.js", () => ({ transcribeVideoPart: transcribe }));
vi.mock("../src/bilibili/client.js", () => ({
  resolvePartCid: async () => ({
    cid: 7,
    videoData: { cid: 7, title: "Offline Part", duration: 60 },
    pages: [{ page: 1, cid: 7, duration: 60, title: "Offline Part" }],
  }),
  matchPartIdentity: () => ({ page: 1, title: "Offline Part" }),
}));

import { sessionTranscriptCache } from "../src/bilibili/session-transcript-cache.js";
import { pinnedB23Fetch } from "../src/security/pinned-https.js";
import { credentialManager } from "../src/utils/credentials.js";
import { getMcpHandler } from "./helpers/mcp.js";

type Request = {
  method: "tools/call";
  params: {
    name: "get_video_transcript";
    arguments: { bvid_or_url: string; force_asr: boolean };
    _meta?: { progressToken: string | number };
  };
};

const handle = getMcpHandler<Request, { isError?: boolean }>("tools/call");

function call(sendNotification: (notification: ProgressNotification) => Promise<void>, token?: string | number, signal?: AbortSignal, bvidOrUrl = "BV1T6PQzQErF") {
  return handle({
    method: "tools/call",
    params: {
      name: "get_video_transcript",
      arguments: { bvid_or_url: bvidOrUrl, force_asr: true },
      _meta: token === undefined ? undefined : { progressToken: token },
    },
  }, { signal, sendNotification });
}

beforeEach(() => {
  vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
  vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);
});

afterEach(() => {
  sessionTranscriptCache.clear();
  vi.restoreAllMocks();
  transcribe.mockReset();
});

it("keeps ASR progress attached to the caller after resolving a share link", async () => {
  vi.mocked(pinnedB23Fetch).mockResolvedValueOnce(new Response(null, {
    status: 302, headers: { location: "https://www.bilibili.com/video/BV1T6PQzQErF" },
  }));
  const receiving = vi.fn(async (_notification: ProgressNotification) => {});
  transcribe.mockImplementationOnce(async (_request, _deps, _signal, report) => {
    report?.({ stage: "download", receivedBytes: 0, totalBytes: 100 });
    report?.({ stage: "complete" });
    return { segments: [{ from: 0, to: 10, content: "synthetic transcript" }] };
  });
  const result = await call(receiving, "short-link", undefined, "https://b23.tv/yivhXYz");
  expect(result.isError).toBeUndefined();
  expect(pinnedB23Fetch).toHaveBeenCalledTimes(1);
  expect(transcribe).toHaveBeenCalledTimes(1);
  expect(receiving.mock.calls.map(([frame]) => frame.params)).toEqual([
    { progressToken: "short-link", progress: 0, total: 100, message: "Downloading audio" },
    { progressToken: "short-link", progress: 100, total: 100, message: "ASR complete" },
  ]);
});

it("sends throttled redacted progress per active token and isolates transport failures", async () => {
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const output = { segments: [{ from: 0, to: 10, content: "synthetic path /some/private/file" }] };
  const first = new AbortController();
  const canceled = vi.fn(async (_notification: ProgressNotification) => {});
  const receiving = vi.fn(async (_notification: ProgressNotification) => {});
  const silent = vi.fn(async (_notification: ProgressNotification) => {});
  const broken = vi.fn(async (_notification: ProgressNotification) => {
    throw new Error("synthetic client error with Cookie=secret");
  });
  transcribe.mockImplementation(async (_request, _deps, _signal, report) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    report?.({ stage: "download", receivedBytes: 0, totalBytes: 100 });
    report?.({ stage: "download", receivedBytes: 50, totalBytes: 100 });
    first.abort();
    now = 2000;
    report?.({ stage: "download", receivedBytes: 80, totalBytes: 100 });
    report?.({ stage: "model_load", elapsedMs: 0 });
    now = 4000;
    report?.({ stage: "model_load", elapsedMs: 2000 });
    report?.({ stage: "transcribing", segmentCount: 0, endSeconds: 0, durationSeconds: 60 });
    now = 6000;
    report?.({ stage: "transcribing", segmentCount: 1, endSeconds: 10, durationSeconds: 60, text: output.segments[0].content });
    report?.({ stage: "complete" });
    return output;
  });

  const results = await Promise.all([call(canceled, "first", first.signal), call(receiving, 0), call(broken, "broken"), call(silent)]);
  expect(results.map((result) => result.isError === true)).toEqual([true, false, false, false]);
  expect(transcribe).toHaveBeenCalledOnce();
  expect(canceled).toHaveBeenCalledOnce();
  expect(silent).not.toHaveBeenCalled();
  const frames = receiving.mock.calls.map(([frame]) => frame.params);
  expect(frames).toHaveLength(7);
  expect(broken).toHaveBeenCalledTimes(7);
  expect(frames.map((frame) => frame.progressToken)).toEqual(Array(7).fill(0));
  expect(frames.map((frame) => frame.total)).toEqual(Array(7).fill(100));
  expect(frames[0].progress).toBe(0);
  for (let i = 1; i < frames.length; i++) {
    expect(frames[i].progress).toBeGreaterThan(frames[i - 1].progress);
  }
  expect(frames.at(-1)?.progress).toBe(100);
  expect(frames.map((frame) => frame.message)).toEqual([
    "Downloading audio", "Downloading audio", "Loading ASR model", "Loading ASR model",
    "Transcribing audio", "Transcribing audio", "ASR complete",
  ]);
});
