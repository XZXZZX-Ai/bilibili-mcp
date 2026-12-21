import "./fixtures/on-demand.js";
import { promises as dns } from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getVideoInfo, getPlayerData, getVideoSubtitle, getSubtitleContent } from "../src/bilibili/video-api.js";
import { sessionTranscriptCache } from "../src/bilibili/session-transcript-cache.js";
import { cacheManager } from "../src/utils/cache.js";
import { getMcpHandler } from "./helpers/mcp.js";

vi.mock("../src/bilibili/video-api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/bilibili/video-api.js")>(),
  getVideoInfo: vi.fn(),
  getPlayerData: vi.fn(),
  getVideoSubtitle: vi.fn(),
  getSubtitleContent: vi.fn(),
}));

const BVID = "BV1dkmozoEai";
const SHORT_URL = "https://b23.tv/yivhXYz";
const VIDEO_URL = `https://www.bilibili.com/video/${BVID}`;
const PUBLIC_ADDRESS = { address: "8.8.8.8", family: 4 };
const handler = getMcpHandler<
  {
    method: "tools/call";
    params: { name: string; arguments: Record<string, unknown> };
  },
  { content: Array<{ text: string }>; isError?: boolean }
>("tools/call");

function callVideoTool(
  bvidOrUrl: string,
  name = "get_video_metadata",
  args: Record<string, unknown> = {},
) {
  return handler({ method: "tools/call", params: {
    name,
    arguments: { bvid_or_url: bvidOrUrl, ...args },
  } });
}

function mockShortLinkResponse(statusCode: number, location?: string) {
  return ((
    _url: URL,
    _options: https.RequestOptions,
    onResponse: (response: PassThrough) => void,
  ) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      destroy: vi.fn(),
      end: () => queueMicrotask(() => {
        const response = Object.assign(new PassThrough(), {
          statusCode,
          headers: location === undefined ? {} : { location },
        });
        onResponse(response);
        response.end();
      }),
    });
  }) as typeof https.request;
}

describe("MCP video share link input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cacheManager.clear();
    sessionTranscriptCache.clear();
    vi.spyOn(dns, "lookup").mockResolvedValue([PUBLIC_ADDRESS]);
    vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("Unexpected HTTPS request in test");
    });
    vi.mocked(getVideoInfo).mockResolvedValue({
      title: "Video",
      cid: 100,
      pages: [
        { cid: 100, page: 1, part: "P1", duration: 60 },
        { cid: 200, page: 2, part: "P2", duration: 60 },
      ],
    } as Awaited<ReturnType<typeof getVideoInfo>>);
    vi.mocked(getPlayerData).mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("resolves a relative hop, strips unused URL components, and reads metadata by exact BV ID", async () => {
    vi.mocked(https.request)
      .mockImplementationOnce(mockShortLinkResponse(302, "/next?unused=value#fragment"))
      .mockImplementationOnce(mockShortLinkResponse(302, VIDEO_URL));

    const result = await callVideoTool(`${SHORT_URL}?unused=a%20b#fragment`);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID, title: "Video" });
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith(BVID);
    expect(vi.mocked(https.request).mock.calls.map(([url]) => String(url)))
      .toEqual([SHORT_URL, "https://b23.tv/next"]);
    expect(https.request).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
      agent: false,
      headers: {},
      servername: "b23.tv",
      lookup: expect.any(Function),
    }), expect.any(Function));
  });

  it("preserves the explicit page when the redirect URL includes a different page", async () => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, `${VIDEO_URL}?p=1`));

    const result = await callVideoTool(SHORT_URL, "get_video_chapters", { page: 2 });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID, page: 2, cid: 200 });
    expect(getPlayerData).toHaveBeenCalledExactlyOnceWith(BVID, 200);
  });

  it.each([`?from=BV1aaaaaaaaa`, `#BV1aaaaaaaaa`])("resolves the short link before considering a BV in %s", async (suffix) => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, VIDEO_URL));
    const result = await callVideoTool(SHORT_URL + suffix);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID });
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith(BVID);
    expect(https.request).toHaveBeenCalledTimes(1);
  });


  it("reads the requested Part transcript through a short link", async () => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, VIDEO_URL));
    vi.mocked(getVideoSubtitle).mockResolvedValue({ subtitle: { subtitles: [
      { id: 1, lan: "zh-Hans", lan_doc: "Chinese", subtitle_url: "https://example.test/subtitle.json" },
    ] } });
    vi.mocked(getSubtitleContent).mockResolvedValue({ body: [{ from: 1, to: 2, location: 2, content: "Synthetic subtitle" }] });
    const result = await callVideoTool(SHORT_URL, "get_video_transcript", { page: 2, include_timestamps: true });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID, page: 2, data_source: "subtitle", transcript: expect.stringContaining("Synthetic subtitle") });
    expect(getVideoSubtitle).toHaveBeenCalledExactlyOnceWith(BVID, 200);
  });

  it("paces each redirect within the same five-second deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1_000);
    const starts: number[] = [];
    vi.mocked(https.request).mockImplementation((...args) => {
      starts.push(Date.now());
      return mockShortLinkResponse(302, starts.length === 3 ? VIDEO_URL : "/next")(...args);
    });
    const pending = callVideoTool(SHORT_URL);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(starts).toHaveLength(3);
    expect(starts.slice(1).map((start, index) => start - starts[index])).toEqual([500, 500]);
  });

  it.each([BVID, VIDEO_URL])("keeps %s on the local parsing path", async (input) => {
    const result = await callVideoTool(input);

    expect(result.isError).toBeUndefined();
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith(BVID);
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it.each([
    "http://b23.tv/short",
    "https://b23.tv.example.com/short",
    "https://b23.tv:8443/short",
    "https://user@b23.tv/short",
    "https://b23.tv/",
  ])("rejects unsupported input %s before DNS", async (input) => {
    const result = await callVideoTool(input);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(getVideoInfo).not.toHaveBeenCalled();
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it.each([
    [302, undefined, /invalid redirect/],
    [302, `https://example.com/video/${BVID}`, /official Bilibili video URL/],
    [302, `http://www.bilibili.com/video/${BVID}`, /official Bilibili video URL/],
    [302, `https://www.bilibili.com/video/av123?id=${BVID}`, /BV ID in its path/],
    [302, `https://www.bilibili.com/opus/${BVID}`, /BV ID in its path/],
    [404, undefined, /may have expired/],
    [205, undefined, /may have expired/],
  ] as const)("returns a structured error for HTTP %s and target %s", async (status, location, message) => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(status, location));

    const result = await callVideoTool(SHORT_URL);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringMatching(message),
    });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
  });

  it("bounds the number of requests in a redirect loop", async () => {
    vi.mocked(https.request).mockImplementation(mockShortLinkResponse(302, "/next"));

    const result = await callVideoTool(SHORT_URL);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("redirect limit"),
    });
    expect(https.request).toHaveBeenCalledTimes(3);
    expect(getVideoInfo).not.toHaveBeenCalled();
  });

  it("keeps short-link risk control separate from direct video reads", async () => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(412));
    const result = await callVideoTool(SHORT_URL);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "UPSTREAM_RISK_CONTROL", retryable: false, user_action_required: true,
      details: { endpoint_family: "short_link", status_code: 412 },
    });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
    const direct = await callVideoTool(BVID);
    expect(direct.isError).toBeUndefined();
    expect(JSON.parse(direct.content[0].text)).toMatchObject({ bvid: BVID });
    expect(https.request).toHaveBeenCalledTimes(1);
  });

  it("resolves an approved short link through standard Fake-IP with certificate validation", async () => {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: "198.18.2.3", family: 4 }]);
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, VIDEO_URL));
    const result = await callVideoTool(SHORT_URL);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID });
    expect(https.request).toHaveBeenCalledExactlyOnceWith(expect.any(URL), expect.objectContaining({
      agent: false, headers: {}, servername: "b23.tv", rejectUnauthorized: true,
    }), expect.any(Function));
  });

  it("explains how to recover if a standard Fake-IP short-link connection fails", async () => {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: "198.18.2.3", family: 4 }]);
    vi.mocked(https.request).mockImplementationOnce(() => {
      const request = new EventEmitter();
      return Object.assign(request, { end: () => queueMicrotask(() => request.emit("error", new Error("fixture TLS failure"))), destroy: vi.fn() }) as unknown as ReturnType<typeof https.request>;
    });
    const result = await callVideoTool(SHORT_URL);
    expect(result.isError).toBe(true);
    const error = JSON.parse(result.content[0].text);
    expect(error).toMatchObject({ code: "SHORT_LINK_FAKE_IP_DNS", retryable: false, user_action_required: true });
    expect(error.next_steps_zh.join(" ")).toContain("+.b23.tv");
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
  });

  it("rejects a non-public address on a subsequent hop", async () => {
    vi.mocked(dns.lookup).mockResolvedValueOnce([PUBLIC_ADDRESS])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, "/next"));

    const result = await callVideoTool(SHORT_URL);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "NETWORK_ERROR" });
    expect(dns.lookup).toHaveBeenCalledTimes(2);
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
  });

  it("times out while DNS is pending and does not connect on a late result", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1_000);
    let finishLookup: (addresses: Array<typeof PUBLIC_ADDRESS>) => void;
    vi.mocked(dns.lookup).mockReturnValueOnce(new Promise((resolve) => {
      finishLookup = resolve;
    }));

    const pending = callVideoTool(SHORT_URL);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "NETWORK_TIMEOUT",
      details: { timeout_ms: 5_000 },
    });
    expect(dns.lookup).toHaveBeenCalledOnce();
    finishLookup!([PUBLIC_ADDRESS]);
    await vi.advanceTimersByTimeAsync(0);
    expect(https.request).not.toHaveBeenCalled();
    expect(getVideoInfo).not.toHaveBeenCalled();
  });

  it("uses the remaining deadline when the next hop is still resolving DNS", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1_000);
    let finishFirstLookup!: (addresses: Array<typeof PUBLIC_ADDRESS>) => void;
    let finishSecondLookup!: (addresses: Array<typeof PUBLIC_ADDRESS>) => void;
    vi.mocked(dns.lookup)
      .mockReturnValueOnce(new Promise((resolve) => { finishFirstLookup = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { finishSecondLookup = resolve; }));
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, "/next"));

    const pending = callVideoTool(SHORT_URL);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    finishFirstLookup([PUBLIC_ADDRESS]);
    await vi.advanceTimersByTimeAsync(0);
    expect(dns.lookup).toHaveBeenCalledTimes(2);
    expect(https.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "NETWORK_TIMEOUT", details: { timeout_ms: 5_000 } });
    finishSecondLookup([PUBLIC_ADDRESS]);
    await vi.advanceTimersByTimeAsync(0);
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
  });
});
