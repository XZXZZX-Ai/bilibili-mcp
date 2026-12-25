import "./fixtures/on-demand.js";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockGetVideoInfo = vi.fn();
const mockGetVideoSubtitle = vi.fn();
const mockGetPlayerData = vi.fn();
const mockGetSubtitleContent = vi.fn();
const mockCheckLoginStatus = vi.fn();
const mockResolvePartCid = vi.fn();
const mockTranscribeVideoPart = vi.fn();

const selected = vi.hoisted(() => ({ kind: "faster-whisper", model: "tiny" }));
vi.mock("../src/asr/provider.js", async (original) => ({
  ...await original<typeof import("../src/asr/provider.js")>(),
  readAsrProvider: () => ({ kind: selected.kind, state: { kind: "ready", modelKey: selected.model } }),
}));
vi.mock("../src/asr/transcription.js", () => ({
  transcribeVideoPart: (...args: unknown[]) => mockTranscribeVideoPart(...args),
}));

vi.mock("../src/bilibili/client.js", () => ({
  getVideoInfo: (...args: unknown[]) => mockGetVideoInfo(...args),
  getVideoSubtitle: (...args: unknown[]) => mockGetVideoSubtitle(...args),
  getPlayerData: (...args: unknown[]) => mockGetPlayerData(...args),
  getSubtitleContent: (...args: unknown[]) => mockGetSubtitleContent(...args),
  checkLoginStatus: (...args: unknown[]) => mockCheckLoginStatus(...args),
  resolvePartCid: (...args: unknown[]) => mockResolvePartCid(...args),
  matchPartIdentity: (cid: number, pages: Array<{ cid: number; page: number; title: string }>, fallback: string) => {
    const match = pages.find((p) => p.cid === cid);
    return match ? { page: match.page, title: match.title } : { page: 1, title: fallback };
  },
}));

import {
  getVideoInfoWithSubtitle,
  getVideoTranscriptData,
} from "../src/bilibili/subtitle.js";
import type { TranscriptSearchOptions } from "../src/bilibili/types.js";
import { sessionTranscriptCache } from "../src/bilibili/session-transcript-cache.js";
import { cacheManager } from "../src/utils/cache.js";
import { credentialManager } from "../src/utils/credentials.js";
import { getOperationSignal } from "../src/security/operation-context.js";
import {
  AsrError, BilibiliAPIError, NetworkError, NoSubtitleError, TimeoutError, UpstreamResponseError, UpstreamRiskControlError,
} from "../src/utils/errors.js";

afterEach(() => {
  selected.kind = "faster-whisper";
  selected.model = "tiny";
  credentialManager.clearCredentials();
});

function deferred<T>() {
  let complete = (_value: T) => { throw new Error("Promise was not initialized"); };
  const promise = new Promise<T>((resolve) => { complete = resolve; });
  return { promise, resolve: complete };
}

function makeFakeSubtitles(subs: Array<Record<string, unknown>>) {
  return {
    subtitle: { subtitles: subs },
  };
}

function makeFakeSubtitleContent(
  body: Array<{ from: number; to: number; content: string; location?: number }>,
) {
  return { body };
}

function defaultPages() {
  return [{ page: 1, cid: 12345, title: "Part 1", duration: 120 }];
}

function defaultVideoData() {
  return {
    title: "Test Video",
    desc: "Video description text",
    cid: 12345,
    pages: undefined,
  };
}

beforeEach(() => {
  vi.spyOn(credentialManager, "loadFromEnv").mockReturnValue(null);
  vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);
  cacheManager.clear();
  sessionTranscriptCache.clear();
  mockGetVideoInfo.mockReset();
  mockGetVideoSubtitle.mockReset();
  mockGetPlayerData.mockReset();
  mockGetSubtitleContent.mockReset();
  mockCheckLoginStatus.mockReset();
  mockResolvePartCid.mockReset();
  mockTranscribeVideoPart.mockReset();

  mockGetPlayerData.mockResolvedValue({ view_points: [] });

  mockGetVideoInfo.mockResolvedValue({
    title: "Test Video",
    desc: "Video description text",
    cid: 12345,
  });

  mockResolvePartCid.mockResolvedValue({
    cid: 12345,
    pages: defaultPages(),
    videoData: defaultVideoData(),
  });

  mockGetVideoSubtitle.mockResolvedValue(
    makeFakeSubtitles([
      { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "//example.test/zh.json" },
      { id: 2, lan: "en", lan_doc: "English", subtitle_url: "//example.test/en.json" },
    ]),
  );

  mockGetSubtitleContent.mockResolvedValue(
    makeFakeSubtitleContent([
      { from: 0, to: 1, content: "Hello" },
      { from: 1, to: 2, content: "World" },
    ]),
  );

  mockCheckLoginStatus.mockResolvedValue({ isLogin: true });
  mockTranscribeVideoPart.mockResolvedValue({
    language: "zh",
    segments: [
      { from: 0, to: 1, content: "ASR Hello" },
      { from: 1, to: 2, content: "ASR World" },
    ],
  });
});

function getTranscriptWithAsr(
  options: {
    fallbackToDescription?: boolean;
    page?: number;
    includeTimestamps?: boolean;
    startSeconds?: number;
    endSeconds?: number;
    search?: TranscriptSearchOptions;
    forceAsr?: boolean;
    signal?: AbortSignal;
  } = {},
) {
  return getVideoTranscriptData(
    "BV1T6PQzQErF",
    undefined,
    options.fallbackToDescription ?? false,
    options.page,
    options.includeTimestamps,
    options.startSeconds,
    options.endSeconds,
    options.search,
    true,
    undefined,
    options.forceAsr,
    options.signal,
  );
}

describe("session transcript reuse", () => {
  const bvid = "BV1T6PQzQErF";

  it("shares raw subtitles with video-info and serves range and keyword requests offline", async () => {
    expect((await getVideoInfoWithSubtitle(bvid)).video_info.subtitle_text).toBe("Hello\nWorld");
    expect((await getVideoTranscriptData(bvid, undefined, false, undefined, true, 1.5)).transcript)
      .toContain("World");
    const searched = await getVideoTranscriptData(
      bvid, undefined, false, undefined, false, 1.5, 2, { query: "world", max_matches: 10, context_segments: 1 },
    );
    expect(searched.matches).toHaveLength(1);
    expect(mockResolvePartCid).toHaveBeenCalledTimes(1);
    expect(mockGetVideoSubtitle).toHaveBeenCalledTimes(1);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
  });

  it("reuses ASR only for modes that authorize it, preferring cached subtitles", async () => {
    await getTranscriptWithAsr({ forceAsr: true });
    expect((await getTranscriptWithAsr()).data_source).toBe("asr");
    expect(mockGetVideoSubtitle).not.toHaveBeenCalled();
    expect((await getVideoTranscriptData(bvid)).data_source).toBe("subtitle");
    expect((await getTranscriptWithAsr()).data_source).toBe("subtitle");
    expect((await getTranscriptWithAsr({ forceAsr: true })).data_source).toBe("asr");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
  });

  it("partitions repeated recognition by provider and model", async () => {
    const choice = fc.record({
      kind: fc.constantFrom("faster-whisper", "fixture-provider"),
      model: fc.constantFrom("tiny", "base", "small"),
    });
    await fc.assert(fc.asyncProperty(fc.array(choice, { minLength: 3, maxLength: 12 }), async (sequence) => {
      sessionTranscriptCache.clear();
      mockTranscribeVideoPart.mockClear();
      const seen = new Set<string>();
      for (const item of sequence) {
        Object.assign(selected, item);
        const content = item.kind + "/" + item.model;
        seen.add(content);
        mockTranscribeVideoPart.mockResolvedValue({ segments: [{ from: 0, to: 1, content }] });
        expect((await getTranscriptWithAsr({ forceAsr: true })).transcript).toBe(content);
      }
      expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(seen.size);
    }), { numRuns: 20, seed: 30302 });
  });

  it("reuses only complete interval coverage across any ordered pair of ranges", async () => {
    const range = fc.tuple(fc.integer({ min: 0, max: 120 }), fc.integer({ min: 0, max: 120 }))
      .map(([a, b]) => ({ startSeconds: Math.min(a, b), endSeconds: Math.max(a, b), forceAsr: true }));
    mockTranscribeVideoPart.mockResolvedValue({ segments: [{ from: 0, to: 120, content: "speech" }] });
    await fc.assert(fc.asyncProperty(range, range, async (first, next) => {
      sessionTranscriptCache.clear();
      mockTranscribeVideoPart.mockClear();
      await getTranscriptWithAsr(first);
      await getTranscriptWithAsr(next);
      const contained = first.startSeconds <= next.startSeconds && first.endSeconds >= next.endSeconds;
      expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(contained ? 1 : 2);
      await getTranscriptWithAsr({ forceAsr: true });
      expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(contained ? 2 : 3);
    }), { numRuns: 100 });
  });

  it("does not cache an empty interval from nonempty padding", async () => {
    const request = { startSeconds: 3, endSeconds: 4, forceAsr: true };
    expect((await getTranscriptWithAsr(request)).transcript).toBe("");
    expect((await getTranscriptWithAsr(request)).transcript).toBe("");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(2);
  });

  it("refreshes recency and evicts the least recently used entry at 32 Parts", async () => {
    const read = (index: number) => getVideoTranscriptData("BV1T6PQzQ" + String(index).padStart(3, "0"));
    for (let i = 0; i < 32; i++) await read(i);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(32);
    await read(0);
    await read(32);
    await read(0);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(33);
    await read(1);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(34);
  });

  it("uses a 30-minute TTL from insertion", async () => {
    const time = vi.spyOn(Date, "now");
    const now = Date.now();
    try {
      await getVideoTranscriptData(bvid);
      time.mockReturnValue(now + 30 * 60 * 1000 - 1);
      await getVideoTranscriptData(bvid);
      expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
      time.mockReturnValue(now + 30 * 60 * 1000 + 1000);
      await getVideoTranscriptData(bvid);
      expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
    } finally {
      time.mockRestore();
    }
  });

  it("evicts by UTF-8 byte weight within the entry ceiling", async () => {
    const text = "讲".repeat(9500);
    const body = Array.from({ length: 50 }, (_, from) => ({ from, to: from + 1, content: text }));
    mockGetSubtitleContent.mockResolvedValue({ body });
    const read = (index: number) => getVideoTranscriptData(
      "BV1T6PQzQ" + String(index).padStart(3, "0"),
      undefined, false, undefined, false, 0, 0,
    );
    for (let i = 0; i < 6; i++) expect((await read(i)).transcript).toBe(text);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(6);
    await read(5);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(6);
    await read(0);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(7);
  });

  it("partitions both tool caches on credential changes", async () => {
    const credentials = { sessdata: "synthetic-first", bili_jct: "synthetic", dedeuserid: "101", expiresAt: 4e12 };
    credentialManager.setCredentials(credentials);
    expect((await getVideoInfoWithSubtitle(bvid)).video_info.subtitle_text).toBe("Hello\nWorld");
    credentialManager.setCredentials({ ...credentials, sessdata: "synthetic-second", dedeuserid: "202" });
    mockGetSubtitleContent.mockResolvedValue({ body: [{ from: 0, to: 1, content: "Other account" }] });
    expect((await getVideoInfoWithSubtitle(bvid)).video_info.subtitle_text).toBe("Other account");
    expect((await getVideoTranscriptData(bvid)).transcript).toBe("Other account");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
  });

  it("aborts the shared subtitle fetch when the last waiter detaches", async () => {
    const started = deferred<AbortSignal | undefined>();
    const stopped = deferred<void>();
    mockGetSubtitleContent.mockImplementationOnce(() => {
      const signal = getOperationSignal();
      started.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          stopped.resolve();
          reject(signal.reason);
        }, { once: true });
      });
    });
    const first = new AbortController();
    const second = new AbortController();
    const read = (signal: AbortSignal) => getVideoTranscriptData(
      bvid, undefined, false, undefined, false, undefined, undefined,
      undefined, false, false, false, signal,
    );
    const a = read(first.signal);
    const b = read(second.signal);
    const signal = await started.promise;
    expect(signal).toBeInstanceOf(AbortSignal);
    first.abort();
    await expect(a).rejects.toHaveProperty("name", "AbortError");
    expect(signal?.aborted).toBe(false);
    second.abort();
    await expect(b).rejects.toHaveProperty("name", "AbortError");
    expect(signal?.aborted).toBe(true);
    await stopped.promise;
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
    await expect(getVideoTranscriptData(bvid)).resolves.toMatchObject({ transcript: "Hello\nWorld" });
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
  });

  it("coalesces same-Part ASR and detaches a canceled caller", async () => {
    const started = deferred<AbortSignal>();
    const output = deferred<{ segments: [{ from: number; to: number; content: string }] }>();
    mockTranscribeVideoPart.mockImplementationOnce((_request, _deps, signal: AbortSignal) => {
      started.resolve(signal);
      return output.promise;
    });
    const first = new AbortController();
    const a = getTranscriptWithAsr({ forceAsr: true, signal: first.signal });
    const sharedSignal = await started.promise;
    const b = getTranscriptWithAsr({ forceAsr: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    first.abort();
    await expect(a).rejects.toHaveProperty("name", "AbortError");
    expect(sharedSignal.aborted).toBe(false);
    output.resolve({ segments: [{ from: 0, to: 1, content: "Shared ASR" }] });
    await expect(b).resolves.toMatchObject({ data_source: "asr", transcript: "Shared ASR" });
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
  });
  it("propagates the ASR slot limit across different Parts", async () => {
    const pages = [...defaultPages(), { page: 2, cid: 67890, title: "Part 2", duration: 120 }];
    mockResolvePartCid.mockImplementation(async (_url, page) => ({
      cid: page === 2 ? 67890 : 12345,
      pages,
      videoData: defaultVideoData(),
    }));
    const started = deferred<void>();
    const finish = deferred<{ segments: [{ from: number; to: number; content: string }] }>();
    mockTranscribeVideoPart.mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    }).mockRejectedValueOnce(new AsrError("ASR_BUSY", "Another ASR job is active.", true));
    const first = getTranscriptWithAsr({ forceAsr: true, page: 1 });
    await started.promise;
    try {
      await expect(getTranscriptWithAsr({ forceAsr: true, page: 2 })).rejects.toHaveProperty("code", "ASR_BUSY");
      expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(2);
      expect(mockTranscribeVideoPart.mock.calls.map(([request]) => request.cid)).toEqual([12345, 67890]);
    } finally {
      finish.resolve({ segments: [{ from: 0, to: 1, content: "First Part" }] });
      await first;
    }
  });

});

describe("getVideoInfoWithSubtitle - transient subtitle errors", () => {
  it("keeps a temporary subtitle error visible and allows a later retry", async () => {
    mockGetVideoSubtitle
      .mockRejectedValueOnce(new Error("Temporary network failure"))
      .mockResolvedValueOnce(
        makeFakeSubtitles([
          {
            id: 1,
            lan: "zh-Hans",
            lan_doc: "Chinese",
            subtitle_url: "//example.test/zh.json",
          },
        ]),
      );

    await expect(
      getVideoInfoWithSubtitle("BV1R6PQzQErF"),
    ).rejects.toThrow("Temporary network failure");
    const secondResult = await getVideoInfoWithSubtitle("BV1R6PQzQErF");

    expect(secondResult.data_source).toBe("subtitle");
    expect(mockGetVideoSubtitle).toHaveBeenCalledTimes(2);
  });
});

describe("getVideoTranscriptData - subtitle success", () => {
  it('returns data_source "subtitle"', async () => {
    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("subtitle");
  });

  it("returns merged transcript with newlines", async () => {
    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.transcript).toBe("Hello\nWorld");
  });

  it("returns title and bvid", async () => {
    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.title).toBe("Test Video");
    expect(result.bvid).toBe("BV1T6PQzQErF");
    expect(result.language).toBe("zh-Hans");
  });

  it("does not inspect ASR when fallback_to_asr is omitted", async () => {
    await getVideoTranscriptData("BV1T6PQzQErF");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("keeps native subtitles ahead of explicitly requested ASR", async () => {
    const result = await getTranscriptWithAsr();
    expect(result.data_source).toBe("subtitle");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("never invokes ASR for get_video_info when subtitles are absent", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    const result = await getVideoInfoWithSubtitle("BV1R6PQzQErF");

    expect(result.data_source).toBe("description");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });
});

describe("getVideoInfoWithSubtitle - ai-zh integrity assessment", () => {
  it("returns description and does not cache an unstable ai-zh body", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Second" }]));

    const first = await getVideoInfoWithSubtitle("BV1T6PQzQErF");
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Third" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Fourth" }]));
    const second = await getVideoInfoWithSubtitle("BV1T6PQzQErF");

    expect(first.data_source).toBe("description");
    expect(first.video_info.subtitle_text).toBeUndefined();
    expect(second.data_source).toBe("description");
    expect(mockGetVideoSubtitle).toHaveBeenCalledTimes(2);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(4);
  });

  it("returns description for a stable non-Chinese ai-zh body", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    const englishBody = [
      "The quick brown fox jumps over the lazy dog while waiting for the train to arrive at the station this morning without any delay.",
      "Farmers harvest the ripe wheat fields and load the golden grain onto wooden carts before the evening rain begins to fall.",
    ];
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent(englishBody.map((content) => ({ from: 0, to: 1, content }))),
    );

    const result = await getVideoInfoWithSubtitle("BV1T6PQzQErF");

    expect(result.data_source).toBe("description");
    expect(result.video_info.subtitle_text).toBeUndefined();
  });
});

describe("getVideoTranscriptData - explicit ASR fallback", () => {
  it("uses ASR only after an authenticated empty subtitle list", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    const result = await getTranscriptWithAsr();

    expect(mockCheckLoginStatus).toHaveBeenCalledOnce();
    expect(mockTranscribeVideoPart).toHaveBeenCalledWith({
      bvid: "BV1T6PQzQErF",
      cid: 12345,
      durationSeconds: 120,
      biasingPrompt: "Test Video, Part 1",
    }, { provider: expect.objectContaining({ kind: "faster-whisper" }), onMigrated: expect.any(Function) }, expect.any(AbortSignal), expect.any(Function));
    expect(result).toMatchObject({
      data_source: "asr",
      language: "zh",
      transcript: "ASR Hello\nASR World",
      page: 1,
    });
  });

  it("passes a shared AbortSignal to ASR after confirmed subtitle absence", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    const controller = new AbortController();

    await expect(
      getTranscriptWithAsr({ signal: controller.signal }),
    ).resolves.toMatchObject({ data_source: "asr" });

    expect(mockTranscribeVideoPart).toHaveBeenCalledWith(
      {
        bvid: "BV1T6PQzQErF",
        cid: 12345,
        durationSeconds: 120,
        biasingPrompt: "Test Video, Part 1",
      },
      { provider: expect.objectContaining({ kind: "faster-whisper" }), onMigrated: expect.any(Function) },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(mockTranscribeVideoPart.mock.calls[0]?.[2]).not.toBe(controller.signal);
  });

  it("uses ASR after a definitively empty subtitle body", async () => {
    mockGetSubtitleContent.mockResolvedValue(makeFakeSubtitleContent([]));

    await expect(getTranscriptWithAsr()).resolves.toMatchObject({ data_source: "asr" });
    expect(mockTranscribeVideoPart).toHaveBeenCalledOnce();
  });

  it("reuses timestamps and range filtering for ASR segments", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockTranscribeVideoPart.mockResolvedValue({
      language: "en",
      segments: [
        { from: 0, to: 5, content: "early" },
        { from: 5, to: 10, content: "middle" },
        { from: 10, to: 15, content: "late" },
      ],
    });

    const result = await getTranscriptWithAsr({
      includeTimestamps: true,
      startSeconds: 6,
      endSeconds: 12,
    });

    expect(result.transcript).toContain("middle");
    expect(result.transcript).toContain("late");
    expect(result.transcript).not.toContain("early");
    expect(result.transcript).toContain("[00:00:05 --> 00:00:10]");
  });

  it("reuses keyword, context, source, and timestamp URLs for ASR segments", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockTranscribeVideoPart.mockResolvedValue({
      language: "en",
      segments: [
        { from: 0, to: 2, content: "before" },
        { from: 2, to: 4, content: "ASR MATCH" },
        { from: 4, to: 6, content: "after" },
      ],
    });

    const result = await getTranscriptWithAsr({ search: searchOpts("match") });

    expect(result.data_source).toBe("asr");
    expect(result.total_matches).toBe(1);
    expect(result.matches?.[0].context).toContain("before");
    expect(result.matches?.[0].context).toContain("after");
    expect(result.matches?.[0].timestamp_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/?t=2");
  });

  it("never treats generic subtitle/network failure as ASR input", async () => {
    mockGetVideoSubtitle.mockRejectedValue(new Error("network failed"));

    await expect(getTranscriptWithAsr({ fallbackToDescription: true })).rejects.toThrow("network failed");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("propagates Cookie failure without ASR", async () => {
    mockGetVideoSubtitle.mockRejectedValue(new BilibiliAPIError("expired", "COOKIE_EXPIRED"));

    await expect(getTranscriptWithAsr()).rejects.toMatchObject({ code: "COOKIE_EXPIRED" });
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("uses description only when both fallbacks are explicit and playback has a valid empty audio set", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockTranscribeVideoPart.mockResolvedValue(null);

    await expect(getTranscriptWithAsr({ fallbackToDescription: true })).resolves.toMatchObject({
      data_source: "description",
      transcript: "Video description text",
    });
  });

  it("keeps ASR readiness and execution errors visible instead of using description", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockTranscribeVideoPart.mockRejectedValue(new Error("ASR not ready"));

    await expect(getTranscriptWithAsr({ fallbackToDescription: true })).rejects.toThrow("ASR not ready");
  });

  it("extracts range-matched Chapter biasing without descriptions/tags, partitions ASR cache by biasing identity, and degrades cleanly if chapters fail", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockGetPlayerData.mockResolvedValue({
      view_points: [
        { content: "Silero VAD 原理", from: 0, to: 60 },
        { content: "CUDA 推理加速", from: 60, to: 120 },
      ],
    });
    mockTranscribeVideoPart
      .mockResolvedValueOnce({
        language: "zh",
        segments: [{ from: 10, to: 20, content: "Range A" }],
      })
      .mockResolvedValueOnce({
        language: "zh",
        segments: [{ from: 10, to: 80, content: "Whole" }],
      });

    const firstRange = await getTranscriptWithAsr({ startSeconds: 10, endSeconds: 50, forceAsr: true });
    expect(firstRange.transcript).toBe("Range A");
    expect(mockTranscribeVideoPart.mock.calls[0]?.[0]).toMatchObject({
      biasingPrompt: "Test Video, Part 1, Silero VAD 原理",
    });
    expect(mockTranscribeVideoPart.mock.calls[0]?.[0]?.biasingPrompt).not.toContain("Video description text");

    const sameBiasingSubRange = await getTranscriptWithAsr({ startSeconds: 15, endSeconds: 30, forceAsr: true });
    expect(sameBiasingSubRange.transcript).toBe("Range A");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);

    const wholePart = await getTranscriptWithAsr({ forceAsr: true });
    expect(wholePart.transcript).toBe("Whole");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(2);
    expect(mockTranscribeVideoPart.mock.calls[1]?.[0]).toMatchObject({
      biasingPrompt: "Test Video, Part 1, Silero VAD 原理, CUDA 推理加速",
    });

    sessionTranscriptCache.clear();
    mockTranscribeVideoPart.mockClear();
    mockGetPlayerData.mockRejectedValueOnce(new Error("chapters temporarily unavailable"));
    mockTranscribeVideoPart.mockResolvedValueOnce({
      language: "zh",
      segments: [{ from: 0, to: 5, content: "Fallback without chapters" }],
    });
    const withoutChapters = await getTranscriptWithAsr({ forceAsr: true });
    expect(withoutChapters.transcript).toBe("Fallback without chapters");
    expect(mockTranscribeVideoPart.mock.calls[0]?.[0]).toMatchObject({
      biasingPrompt: "Test Video, Part 1",
    });
  });
});

describe("getVideoTranscriptData - language selection", () => {
  it("prefers explicit preferredLang match", async () => {
    await getVideoTranscriptData("BV1T6PQzQErF", "en");

    expect(mockGetSubtitleContent).toHaveBeenCalledWith("//example.test/en.json");
  });

  it("uses default priority: zh-Hans before en", async () => {
    // Remove zh-Hans from fake data to test priority
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 2, lan: "en", lan_doc: "English", subtitle_url: "//example.test/en.json" },
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    await getVideoTranscriptData("BV1T6PQzQErF");

    // ai-zh has higher priority than en
    expect(mockGetSubtitleContent).toHaveBeenCalledWith("//example.test/ai-zh.json");
  });
});

describe("getVideoTranscriptData - fallback disabled (default)", () => {
  it("throws NoSubtitleError when subtitle list is empty", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([]),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF"),
    ).rejects.toThrow(NoSubtitleError);
  });

  it("throws NoSubtitleError when subtitle body is empty", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([]),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF"),
    ).rejects.toThrow(NoSubtitleError);
  });

  it("rejects oversized merged subtitle text", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 1, content: "x".repeat(500_001) },
      ]),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF"),
    ).rejects.toThrow("Subtitle text exceeds maximum length");
  });

  it("rejects excessive subtitle body item counts", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent(
        Array.from({ length: 5_001 }, (_, index) => ({
          from: index,
          to: index + 1,
          content: "x",
        })),
      ),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF"),
    ).rejects.toThrow("Subtitle body item count exceeds maximum limit");
  });
});

describe("getVideoTranscriptData - fallback enabled", () => {
  it("returns description when subtitle list is empty", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, true);

    expect(result.data_source).toBe("description");
    expect(result.transcript).toBe("Video description text");
    expect(result.title).toBe("Test Video");
  });

  it("returns description when subtitle body is empty", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, true);

    expect(result.data_source).toBe("description");
  });

  it("keeps a general fetch error visible even when description fallback is enabled", async () => {
    mockGetVideoSubtitle.mockRejectedValue(new Error("Network down"));

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF", undefined, true),
    ).rejects.toThrow("Network down");
  });
});

describe("getVideoTranscriptData - COOKIE_EXPIRED propagation", () => {
  it("checks login status when an empty subtitle list would otherwise fall back", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));
    mockCheckLoginStatus.mockResolvedValue({ isLogin: false });

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF", undefined, true),
    ).rejects.toMatchObject({ code: "COOKIE_EXPIRED" });

    expect(mockCheckLoginStatus).toHaveBeenCalledOnce();
  });

  it("rethrows COOKIE_EXPIRED even when fallback is enabled", async () => {
    mockGetVideoSubtitle.mockRejectedValue(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF", undefined, true),
    ).rejects.toThrow(BilibiliAPIError);

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF", undefined, true),
    ).rejects.toThrow("Cookie expired");
  });

  it("rethrows COOKIE_EXPIRED when fallback is disabled", async () => {
    mockGetVideoSubtitle.mockRejectedValue(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF"),
    ).rejects.toThrow(BilibiliAPIError);
  });
});

describe("getVideoTranscriptData - range filtering", () => {
  it("filters segments overlapping the requested range", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 5, content: "early" },
        { from: 5, to: 10, content: "middle" },
        { from: 10, to: 15, content: "late" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      6,
      12,
    );

    expect(result.transcript).toBe("middle\nlate");
  });

  it("includes segment that overlaps start boundary", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 5, to: 10, content: "middle" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      7,
      12,
    );

    expect(result.transcript).toBe("middle");
  });

  it("start-only range includes segments to >= start_seconds", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 5, content: "early" },
        { from: 5, to: 10, content: "middle" },
        { from: 10, to: 15, content: "late" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      10,
      undefined,
    );

    expect(result.transcript).toBe("middle\nlate");
  });

  it("end-only range includes segments from <= end_seconds", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 5, content: "early" },
        { from: 5, to: 10, content: "middle" },
        { from: 10, to: 15, content: "late" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      5,
    );

    expect(result.transcript).toBe("early\nmiddle");
  });
});

describe("getVideoTranscriptData - timestamps", () => {
  it("prefixes lines with HH:MM:SS timestamps", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2.5, content: "Hi" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      true,
    );

    expect(result.transcript).toMatch(/\[00:00:00 --> 00:00:02\] Hi/);
  });

  it("rejects description fallback when timestamps requested and no subtitles available", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        true,
        undefined,
        true,
      ),
    ).rejects.toThrow(NoSubtitleError);
  });

  it("rejects description fallback when range requested and no subtitles available", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        true,
        undefined,
        false,
        10,
        30,
      ),
    ).rejects.toThrow(NoSubtitleError);
  });
});

function searchOpts(
  query: string,
  max_matches = 10,
  context_segments = 1,
): TranscriptSearchOptions {
  return { query, max_matches, context_segments };
}

describe("getVideoTranscriptData - keyword search", () => {
  it("finds case-insensitive literal matches", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "Hello World" },
        { from: 2, to: 4, content: "goodbye" },
        { from: 4, to: 6, content: "hello again" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("hello"),
    );

    expect(result.data_source).toBe("subtitle");
    expect(result.total_matches).toBe(2);
    expect(result.returned_matches).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(2);
    expect(result.matches![0].content).toBe("Hello World");
    expect(result.matches![1].content).toBe("hello again");
  });

  it("counts each matching segment once regardless of occurrences", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "hello hello hello" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("hello"),
    );

    expect(result.total_matches).toBe(1);
    expect(result.matches).toHaveLength(1);
  });

  it("includes timestamped context around each match", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "before" },
        { from: 2, to: 4, content: "MATCH" },
        { from: 4, to: 6, content: "after" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("match"),
    );

    expect(result.matches![0].context).toContain("before");
    expect(result.matches![0].context).toContain("MATCH");
    expect(result.matches![0].context).toContain("after");
  });

  it("respects context_segments=0", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "before" },
        { from: 2, to: 4, content: "MATCH" },
        { from: 4, to: 6, content: "after" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("match", 10, 0),
    );

    const ctx = result.matches![0].context;
    expect(ctx).toContain("MATCH");
    expect(ctx).not.toContain("before");
    expect(ctx).not.toContain("after");
  });

  it("respects max_matches limit", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 1, content: "hit 1" },
        { from: 1, to: 2, content: "hit 2" },
        { from: 2, to: 3, content: "hit 3" },
        { from: 3, to: 4, content: "hit 4" },
        { from: 4, to: 5, content: "hit 5" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("hit", 3),
    );

    expect(result.returned_matches).toBe(3);
    expect(result.total_matches).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(3);
  });

  it("keeps dense overlapping search output under the aggregate budget", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent(
        Array.from({ length: 20 }, (_, index) => ({
          from: index,
          to: index + 1,
          content: `hit-${index}-${"x".repeat(10_000)}`,
        })),
      ),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("hit", 20, 5),
    );

    expect(result.total_matches).toBe(20);
    expect(result.returned_matches).toBeLessThan(20);
    expect(result.returned_matches).toBe(result.matches?.length);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(
      512 * 1024,
    );
  });

  it("returns empty matches and transcript on no match", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "Hello" },
        { from: 2, to: 4, content: "World" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("xyzzy"),
    );

    expect(result.data_source).toBe("subtitle");
    expect(result.total_matches).toBe(0);
    expect(result.matches).toHaveLength(0);
    expect(result.transcript).toBe("");
  });

  it("applies range filter before searching", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 5, content: "hello early" },
        { from: 5, to: 10, content: "hello middle" },
        { from: 10, to: 15, content: "hello late" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      6,
      9,
      searchOpts("hello"),
    );

    expect(result.total_matches).toBe(1);
    expect(result.matches![0].content).toBe("hello middle");
  });

  it("context stays inside the requested range", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 3, content: "outside left" },
        { from: 3, to: 6, content: "hello match" },
        { from: 6, to: 9, content: "outside right" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      3.5,
      5.5,
      searchOpts("hello"),
    );

    const ctx = result.matches![0].context;
    expect(ctx).toContain("hello match");
    expect(ctx).not.toContain("outside left");
    expect(ctx).not.toContain("outside right");
  });

  it("matches Chinese queries", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "你好世界" },
        { from: 2, to: 4, content: "Hello World" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("你好"),
    );

    expect(result.total_matches).toBe(1);
    expect(result.matches![0].content).toBe("你好世界");
  });

  it("builds compact transcript from returned contexts", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: "before" },
        { from: 2, to: 4, content: "HIT ONE" },
        { from: 4, to: 6, content: "after" },
        { from: 6, to: 8, content: "HIT TWO" },
        { from: 8, to: 10, content: "trailing" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("HIT"),
    );

    expect(result.transcript).toContain("HIT ONE");
    expect(result.transcript).toContain("HIT TWO");
  });

  it("exposes hit start/end seconds and content", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 10, to: 15, content: "target" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("target"),
    );

    expect(result.matches![0].start_seconds).toBe(10);
    expect(result.matches![0].end_seconds).toBe(15);
    expect(result.matches![0].content).toBe("target");
  });

  it("rejects an oversized matching context", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 0, to: 2, content: `target${"a".repeat(500_001)}` },
      ]),
    );

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        false,
        undefined,
        false,
        undefined,
        undefined,
        searchOpts("target"),
      ),
    ).rejects.toThrow("Subtitle text exceeds maximum length");
  });
});

describe("getVideoTranscriptData - search rejects description fallback", () => {
  it("throws when subtitles are empty even with fallback enabled", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        true,
        undefined,
        false,
        undefined,
        undefined,
        searchOpts("hello"),
      ),
    ).rejects.toThrow(NoSubtitleError);
  });

  it("throws when subtitle body is empty even with fallback enabled", async () => {
    mockGetSubtitleContent.mockResolvedValue(makeFakeSubtitleContent([]));

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        true,
        undefined,
        false,
        undefined,
        undefined,
        searchOpts("hello"),
      ),
    ).rejects.toThrow(NoSubtitleError);
  });
});

describe("getVideoTranscriptData - evidence links", () => {
  it("builds ordinary source URL preserving exact BVID casing", async () => {
    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.source_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/");
  });

  it("omits p query for single-Part videos", async () => {
    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.source_url).not.toContain("?");
  });

  it("includes resolved p query for multi-Part videos", async () => {
    mockResolvePartCid.mockResolvedValue({
      cid: 77777,
      videoData: defaultVideoData(),
      pages: [
        { page: 1, cid: 12345, title: "P1", duration: 120 },
        { page: 2, cid: 77777, title: "P2", duration: 180 },
      ],
    });

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, false, 2);

    expect(result.source_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/?p=2");
  });

  it("resolves p from CID when page is omitted on a multi-Part video", async () => {
    mockResolvePartCid.mockResolvedValue({
      cid: 77777,
      videoData: { title: "Test Video", desc: "Video description text", cid: 77777 },
      pages: [
        { page: 1, cid: 12345, title: "P1", duration: 120 },
        { page: 2, cid: 77777, title: "P2", duration: 180 },
      ],
    });

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.source_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/?p=2");
  });

  it("adds exact decimal timestamp_url per search match", async () => {
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 12.5, to: 15, content: "target" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("target"),
    );

    expect(result.matches![0].timestamp_url).toBe(
      "https://www.bilibili.com/video/BV1T6PQzQErF/?t=12.5",
    );
  });

  it("timestamp_url inherits resolved p on a multi-Part search", async () => {
    mockResolvePartCid.mockResolvedValue({
      cid: 77777,
      videoData: defaultVideoData(),
      pages: [
        { page: 1, cid: 12345, title: "P1", duration: 120 },
        { page: 2, cid: 77777, title: "P2", duration: 180 },
      ],
    });
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([
        { from: 17, to: 19, content: "target" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      2,
      false,
      undefined,
      undefined,
      searchOpts("target"),
    );

    expect(result.matches![0].timestamp_url).toBe(
      "https://www.bilibili.com/video/BV1T6PQzQErF/?p=2&t=17",
    );
  });

  it("includes source_url on description fallback when subtitle list is empty", async () => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([]));

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, true);

    expect(result.data_source).toBe("description");
    expect(result.source_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/");
  });

  it("includes source_url on description fallback when subtitle body is empty", async () => {
    mockGetSubtitleContent.mockResolvedValue(makeFakeSubtitleContent([]));

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, true);

    expect(result.data_source).toBe("description");
    expect(result.source_url).toBe("https://www.bilibili.com/video/BV1T6PQzQErF/");
  });

  it("does not convert a general error into source-linked description data", async () => {
    mockGetVideoSubtitle.mockRejectedValue(new Error("Network down"));

    await expect(
      getVideoTranscriptData("BV1T6PQzQErF", undefined, true),
    ).rejects.toThrow("Network down");
  });
});

describe("getVideoTranscriptData - AI subtitle classification", () => {
  it('returns data_source "ai_subtitle" for a selected Bilibili ai-zh track', async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(result.language).toBe("ai-zh");
  });

  it('returns data_source "ai_subtitle" for a stable ai-en track after a double read', async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-en", lan_doc: "AI English", subtitle_url: "//example.test/ai-en.json" },
      ]),
    );
    // 80+ 字母的纯英文正文：若语言检查被错误地应用到 ai-en，此正文会触发 ai-zh 的不匹配信号
    const englishBody =
      "This is a stable English AI subtitle body with well over eighty letters in total across the whole transcript.";
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([{ from: 0, to: 1, content: englishBody }]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(result.language).toBe("ai-en");
    // 每个选中的 ai-* 都至少做一次双读稳定性检查
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
  });

  it("keeps a stable human subtitle on the single-read path", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "//example.test/zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("subtitle");
    expect(result.language).toBe("zh-Hans");
    // 人工字幕不进入 AI 双读/完整性评估路径
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
  });

  it('returns data_source "ai_subtitle" in transcript search mode', async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      searchOpts("Hello"),
    );

    expect(result.data_source).toBe("ai_subtitle");
  });
});

describe("getVideoInfoWithSubtitle - AI subtitle classification", () => {
  it('returns data_source "ai_subtitle" for an ai-zh track', async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoInfoWithSubtitle("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(result.video_info.subtitle_text).toBe("Hello\nWorld");
  });
});

describe("getVideoTranscriptData - exclude_ai_subtitles", () => {
  it("prefers a remaining human subtitle when exclude_ai_subtitles is true", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "//example.test/zh.json" },
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      "ai-zh",
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
    );

    expect(result.data_source).toBe("subtitle");
    expect(result.language).toBe("zh-Hans");
    expect(mockGetSubtitleContent).toHaveBeenCalledWith("//example.test/zh.json");
  });

  it("treats AI-only rows as definitive absence with exclude_ai_subtitles", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        true,
      ),
    ).rejects.toBeInstanceOf(NoSubtitleError);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("filters the full ai-* set (ai-zh + ai-en) to definitive absence with exclude_ai_subtitles", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
        { id: 4, lan: "ai-en", lan_doc: "AI English", subtitle_url: "//example.test/ai-en.json" },
      ]),
    );

    await expect(
      getVideoTranscriptData(
        "BV1T6PQzQErF",
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        true,
      ),
    ).rejects.toBeInstanceOf(NoSubtitleError);
    expect(mockGetSubtitleContent).not.toHaveBeenCalled();
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("invokes ASR when exclude_ai_subtitles leaves only AI rows and fallback_to_asr is true", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      true,
    );

    expect(result.data_source).toBe("asr");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
  });
});

describe("getVideoInfoWithSubtitle - exclude_ai_subtitles", () => {
  it("returns description for AI-only rows without caching the result", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const first = await getVideoInfoWithSubtitle("BV1T6PQzQErF", undefined, undefined, true);
    expect(first.data_source).toBe("description");

    const second = await getVideoInfoWithSubtitle("BV1T6PQzQErF", undefined, undefined, true);
    expect(second.data_source).toBe("description");
    expect(mockGetVideoSubtitle).toHaveBeenCalledTimes(2);
  });

  it("returns description for an AI-only ai-zh + ai-en set with exclude_ai_subtitles", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
        { id: 4, lan: "ai-en", lan_doc: "AI English", subtitle_url: "//example.test/ai-en.json" },
      ]),
    );

    const result = await getVideoInfoWithSubtitle("BV1T6PQzQErF", undefined, undefined, true);

    expect(result.data_source).toBe("description");
    expect(mockGetSubtitleContent).not.toHaveBeenCalled();
  });

  it("prefers a human subtitle and caches under an exclude-aware key", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "//example.test/zh.json" },
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const excluded = await getVideoInfoWithSubtitle("BV1T6PQzQErF", undefined, undefined, true);
    expect(excluded.data_source).toBe("subtitle");
    expect(excluded.video_info.subtitle_text).toBe("Hello\nWorld");

    const included = await getVideoInfoWithSubtitle("BV1T6PQzQErF");
    expect(included.data_source).toBe("subtitle");
    expect(mockGetVideoSubtitle).toHaveBeenCalledTimes(2);
  });
});

describe("getVideoTranscriptData - force_asr", () => {
  it("invokes ASR with force_asr even without fallback_to_asr", async () => {
    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      true,
    );

    expect(result.data_source).toBe("asr");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
    expect(mockGetVideoSubtitle).not.toHaveBeenCalled();
  });

  it("force_asr bypasses a valid human subtitle track", async () => {
    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      true,
    );

    expect(result.data_source).toBe("asr");
    expect(mockGetSubtitleContent).not.toHaveBeenCalled();
  });

  it("force_asr wins over exclude_ai_subtitles", async () => {
    const result = await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      true,
    );

    expect(result.data_source).toBe("asr");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
  });
});

describe("getVideoTranscriptData - unstable ai-zh with explicit ASR fallback", () => {
  it("invokes ASR when two reads of the same ai-zh track differ", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Second" }]));

    const result = await getTranscriptWithAsr();

    expect(result.data_source).toBe("asr");
    expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
  });

  it("keeps a stable ai-zh track native without invoking ASR", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getTranscriptWithAsr();

    expect(result.data_source).toBe("ai_subtitle");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
  });

  it("propagates a second-read transport failure without invoking ASR", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockRejectedValueOnce(new Error("Temporary network failure"));

    await expect(getTranscriptWithAsr()).rejects.toThrow("Temporary network failure");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });
});

describe("getVideoTranscriptData - unconditional ai-zh integrity assessment", () => {
  it("rejects an unstable ai-zh body without any fallback", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Second" }]));

    await expect(getVideoTranscriptData("BV1T6PQzQErF")).rejects.toBeInstanceOf(NoSubtitleError);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("keeps a stable ai-zh body native after a double read", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
  });

  it("detects a canonical-body collision when a segment embeds the separator pattern", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 1, to: 2, content: "a\n1|2|b" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([
        { from: 1, to: 2, content: "a" },
        { from: 1, to: 2, content: "b" },
      ]));

    await expect(getVideoTranscriptData("BV1T6PQzQErF")).rejects.toBeInstanceOf(NoSubtitleError);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("accepts a stable ai-zh body whose reads differ only in non-canonical fields", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    const chineseBody =
      "清晨的阳光洒在宁静的山谷之上，农夫们正在田间劳作，为即将到来的丰收做准备，孩子们在溪边嬉戏玩耍，炊烟从村舍缓缓升起。";
    // 第一读带 location、第二读键序不同：规范化只比较精确 [from,to,content] 元组
    mockGetSubtitleContent
      .mockResolvedValueOnce(
        makeFakeSubtitleContent([{ from: 0, to: 1, location: 0, content: chineseBody.repeat(4) }]),
      )
      .mockResolvedValueOnce(
        makeFakeSubtitleContent([{ content: chineseBody.repeat(4), from: 0, to: 1 }]),
      );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("falls back to description for an unstable ai-zh body when authorized", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "Second" }]));

    const result = await getVideoTranscriptData("BV1T6PQzQErF", undefined, true);

    expect(result.data_source).toBe("description");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("propagates a second-read transport failure without any fallback", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    mockGetSubtitleContent
      .mockResolvedValueOnce(makeFakeSubtitleContent([{ from: 0, to: 1, content: "First" }]))
      .mockRejectedValueOnce(new Error("Temporary network failure"));

    await expect(getVideoTranscriptData("BV1T6PQzQErF")).rejects.toThrow(
      "Temporary network failure",
    );
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("rejects a stable non-Chinese ai-zh body as a language mismatch", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    const englishBody = [
      "The quick brown fox jumps over the lazy dog while waiting for the train to arrive at the station this morning without any delay.",
      "Farmers harvest the ripe wheat fields and load the golden grain onto wooden carts before the evening rain begins to fall.",
    ];
    mockGetSubtitleContent.mockResolvedValue(makeFakeSubtitleContent(englishBody.map((content) => ({ from: 0, to: 1, content }))));

    await expect(getVideoTranscriptData("BV1T6PQzQErF")).rejects.toBeInstanceOf(NoSubtitleError);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("accepts a stable same-language ai-zh body regardless of title topic", async () => {
    mockResolvePartCid.mockResolvedValue({
      cid: 12345,
      videoData: { ...defaultVideoData(), title: "Sea Monsters Documentary" },
      pages: [{ page: 1, cid: 12345, title: "Sea Monsters Documentary", duration: 120 }],
    });
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    const chineseBody =
      "清晨的阳光洒在宁静的山谷之上，农夫们正在田间劳作，为即将到来的丰收做准备，孩子们在溪边嬉戏玩耍，炊烟从村舍缓缓升起。";
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([{ from: 0, to: 1, content: chineseBody.repeat(4) }]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("keeps a human subtitle on a single read", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "//example.test/zh.json" },
      ]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("subtitle");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
  });

  it("accepts stable ai-zh when semantic signals are inconclusive", async () => {
    mockGetVideoSubtitle.mockResolvedValue(
      makeFakeSubtitles([
        { id: 3, lan: "ai-zh", lan_doc: "AI Chinese", subtitle_url: "//example.test/ai-zh.json" },
      ]),
    );
    const chineseBody =
      "清晨的阳光洒在宁静的山谷之上，农夫们正在田间劳作，为即将到来的丰收做准备，孩子们在溪边嬉戏玩耍，炊烟从村舍缓缓升起。";
    mockGetSubtitleContent.mockResolvedValue(
      makeFakeSubtitleContent([{ from: 0, to: 1, content: chineseBody.repeat(4) }]),
    );

    const result = await getVideoTranscriptData("BV1T6PQzQErF");

    expect(result.data_source).toBe("ai_subtitle");
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });
});

describe("getVideoTranscriptData - page selection", () => {
  it("calls resolvePartCid with the page number", async () => {
    await getVideoTranscriptData(
      "BV1T6PQzQErF",
      undefined,
      false,
      2,
    );

    expect(mockResolvePartCid).toHaveBeenCalledWith("BV1T6PQzQErF", 2);
  });

  it("uses the resolved CID for subtitle fetching", async () => {
    mockResolvePartCid.mockResolvedValue({
      cid: 77777,
      videoData: defaultVideoData(),
      pages: [
        { page: 1, cid: 12345, title: "P1", duration: 120 },
        { page: 2, cid: 77777, title: "P2", duration: 180 },
      ],
    });

    await getVideoTranscriptData("BV1T6PQzQErF", undefined, false, 2);

    expect(mockGetVideoSubtitle).toHaveBeenCalledWith("BV1T6PQzQErF", 77777);
  });
});

describe("bounded standard subtitle checks", () => {
  const id = "BV1T6PQzQErF";
  const track = (lan: string, id: number) => ({ id, lan, lan_doc: lan, subtitle_url: "//fixture/" + id });
  const cues = (content: string, to = 30) => ({ body: [{ from: 0, to, content }] });

  it.each([
    ["zh-Hans", "zh-CN", 1], ["ai-zh", "ai-zh", 2], ["en", "en", 1], ["ja", "ai-ja", 2],
  ] as const)("respects %s and prefers humans within a language family", async (preference, selected, reads) => {
    const rows = ["ai-zh", "ai-en", "zh-CN", "en", "ai-ja"].map(track);
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles(rows));
    mockGetSubtitleContent.mockResolvedValue(cues("可用"));
    const result = await getVideoTranscriptData(id, preference);
    expect(result.language).toBe(selected);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(reads);
    expect(result.verification?.checks).toContain("nonempty");
    expect(result.verification?.checks.includes("stable")).toBe(reads === 2);
    await getVideoInfoWithSubtitle(id, preference);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(reads);
  });

  it.each([
    ["empty", "zh-Hans", [cues("   ")]],
    ["overlong", "zh-Hans", [cues("rejected", 126)]],
    ["unstable", "ai-zh", [cues("rejected"), cues("different")]],
    ["wrong_language", "ai-zh", [cues("x".repeat(80)), cues("x".repeat(80))]],
  ] as const)("tries the next track for %s and stops at first success", async (reason, lan, values) => {
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([track(lan, 1), track("en", 2), track("ja", 3)]));
    for (const value of values) mockGetSubtitleContent.mockResolvedValueOnce(value);
    mockGetSubtitleContent.mockResolvedValueOnce(cues("accepted"));
    const transcript = await getTranscriptWithAsr();
    expect(transcript).toMatchObject({
      data_source: "subtitle", language: "en", transcript: "accepted",
      verification: { status: "usable", tracks_checked: 2, rejected: [reason] },
    });
    const info = await getVideoInfoWithSubtitle(id);
    expect(info.verification).toEqual(transcript.verification);
    expect(info.video_info.subtitle_text).toBe("accepted");
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(values.length + 1);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
    expect(JSON.stringify(info)).not.toContain("//fixture/");
  });

  it("keeps sparse evidence without another read, background checks, ASR or inferred certainty", async () => {
    mockGetSubtitleContent.mockResolvedValue(cues("一声", 1));
    const info = await getVideoInfoWithSubtitle(id);
    expect(info.verification).toMatchObject({ status: "uncertain", limitations: expect.arrayContaining(["sparse_cues", "audio_not_checked"]) });
    const result = await getTranscriptWithAsr({ search: { query: "none", context_segments: 0, max_matches: 3 } });
    expect(result.verification).toEqual(info.verification);
    expect(result.total_matches).toBe(0);
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(1);
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });

  it("caps subtitle inspection at top 3 ranked tracks, degrades with tracks_capped, and unblocks ASR/description fallback", async () => {
    mockGetVideoSubtitle.mockResolvedValueOnce(makeFakeSubtitles([]));
    expect((await getVideoInfoWithSubtitle(id)).verification?.status).toBe("missing");
    expect(mockCheckLoginStatus).toHaveBeenCalledOnce();
    mockGetVideoSubtitle.mockResolvedValueOnce(makeFakeSubtitles([track("zh-Hans", 1)]));
    mockGetSubtitleContent.mockResolvedValueOnce(cues("invalid", 126));
    await expect(getVideoTranscriptData(id)).rejects.toMatchObject({ verification: { status: "unusable" } });

    sessionTranscriptCache.clear();
    cacheManager.clear();
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles(["zh-Hans", "zh-CN", "zh-Hant", "en", "ja"].map(track)));
    mockGetSubtitleContent.mockResolvedValue({ body: [] });

    await expect(getVideoTranscriptData(id)).rejects.toMatchObject({
      verification: {
        status: "unusable",
        tracks_checked: 3,
        rejected: ["empty", "empty", "empty"],
        limitations: ["audio_not_checked", "tracks_capped"],
      },
    });
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(4);

    const descFallback = await getVideoTranscriptData(id, undefined, true);
    expect(descFallback).toMatchObject({
      data_source: "description",
      verification: {
        status: "unusable",
        tracks_checked: 3,
        limitations: ["audio_not_checked", "tracks_capped"],
      },
    });

    const infoFallback = await getVideoInfoWithSubtitle(id);
    expect(infoFallback).toMatchObject({
      data_source: "description",
      verification: {
        status: "unusable",
        tracks_checked: 3,
        limitations: ["audio_not_checked", "tracks_capped"],
      },
    });

    const asrFallback = await getTranscriptWithAsr();
    expect(asrFallback).toMatchObject({
      data_source: "asr",
      transcript: "ASR Hello\nASR World",
    });
    expect(mockTranscribeVideoPart).toHaveBeenCalledOnce();
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(13);
  });

  it("does not emit tracks_capped when only 3 distinct subtitle URLs exist with trailing duplicates", async () => {
    const first = track("zh-Hans", 1);
    mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([
      first, track("zh-CN", 2), track("zh-Hant", 3), { ...first, lan: "en" },
    ]));
    mockGetSubtitleContent.mockResolvedValue({ body: [] });

    const info = await getVideoInfoWithSubtitle(id);
    expect(info.verification).toEqual({
      status: "unusable",
      tracks_checked: 3,
      rejected: ["empty", "empty", "empty"],
      checks: [],
      limitations: ["audio_not_checked"],
    });
    expect(mockGetSubtitleContent).toHaveBeenCalledTimes(3);
  });

  it.each([
    new BilibiliAPIError("expired", "COOKIE_EXPIRED"), new TimeoutError("timeout", 5000),
    new NetworkError("transport"), new UpstreamResponseError("parse"),
    new UpstreamRiskControlError("video", { kind: "risk_352" }),
  ])("propagates $name failures in both tools", async error => {
    for (const read of [() => getTranscriptWithAsr({ fallbackToDescription: true }), () => getVideoInfoWithSubtitle(id)]) {
      mockGetSubtitleContent.mockResolvedValueOnce({ body: [] }).mockRejectedValueOnce(error);
      await expect(read()).rejects.toBe(error);
    }
    expect(mockTranscribeVideoPart).not.toHaveBeenCalled();
  });
});

it("does not spend the alternative budget on duplicate subtitle URLs", async () => {
  const repeated = { lan: "zh-Hans", id: 1, lan_doc: "重复", subtitle_url: "//fixture/1" };
  mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([
    repeated, repeated, repeated, { ...repeated, id: 2, lan: "en", subtitle_url: "//fixture/2" },
  ]));
  mockGetSubtitleContent.mockImplementation(async url => url === "//fixture/1" ? { body: [] }
    : { body: [{ from: 0, to: 15, content: "valid" }] });
  expect((await getTranscriptWithAsr()).transcript).toBe("valid");
  expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
});

it("looks for timed subtitles when an earlier forced transcript was text only", async () => {
  mockTranscribeVideoPart.mockResolvedValueOnce({
    segments: [], text: "plain",
    asr: { provider: "local_service", timing: "untimed", model: "test", ownership: "user" },
  });
  expect((await getTranscriptWithAsr({ forceAsr: true })).transcript).toBe("plain");
  const timed = await getTranscriptWithAsr({ search: { query: "Hello", context_segments: 0, max_matches: 1 } });
  expect(timed).toMatchObject({ data_source: "subtitle", total_matches: 1 });
  expect(mockTranscribeVideoPart).toHaveBeenCalledTimes(1);
});

it("cannot bypass AI checks with a padded or upper-case language code", async () => {
  const id = "BV1T6PQzQErF";
  mockGetVideoSubtitle.mockResolvedValue(makeFakeSubtitles([
    { id: 4, lan: " AI-zh ", lan_doc: "AI", subtitle_url: "//fixture/4" },
  ]));
  expect((await getVideoInfoWithSubtitle(id, undefined, undefined, true)).data_source).toBe("description");
  expect(mockGetSubtitleContent).not.toHaveBeenCalled();
  expect((await getVideoTranscriptData(id)).data_source).toBe("ai_subtitle");
  expect(mockGetSubtitleContent).toHaveBeenCalledTimes(2);
});
