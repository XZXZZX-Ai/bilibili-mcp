import { promises as dns } from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getVideoInfo, getPlayerData, getVideoSubtitle, getSubtitleContent } from "../src/bilibili/video-api.js";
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
    "https://www.bilibili.com/video/av117846386416230",
    "https://www.BILIBILI.COM/video/av117846386416230",
    "https://www.bilibili.com/s/video/av117846386416230",
    "https://www.bilibili.com/video/av117846386416230?from=b23.tv",
    "av117846386416230",
  ])("resolves AV input %s locally to its canonical BV ID without DNS", async (input) => {
    const result = await callVideoTool(input);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: "BV1gMSgzHEcJ" });
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith("BV1gMSgzHEcJ");
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it("returns VALIDATION_ERROR instead of UNKNOWN_ERROR for a Bilibili URL without a video ID", async () => {
    const result = await callVideoTool("https://www.bilibili.com/read/cv12345");

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(getVideoInfo).not.toHaveBeenCalled();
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
    [
      "AV share text",
      "【2026年AI就已经觉醒了? 如果AI失控会有多恐怖?-哔哩哔哩】 https://www.bilibili.com/video/av117846386416230",
      "BV1gMSgzHEcJ",
    ],
    [
      "BV share text with query",
      `【测试视频-哔哩哔哩】 ${VIDEO_URL}/?share_source=copy_web&vd_source=abc`,
      BVID,
    ],
    [
      "AV share text with unrelated BV query param",
      "【标题】 https://www.bilibili.com/video/av117846386416230?from=BV1aaaaaaaaa",
      "BV1gMSgzHEcJ",
    ],
    [
      "AV share text with b23.tv in query param",
      "【标题】 https://www.bilibili.com/video/av117846386416230?from=b23.tv",
      "BV1gMSgzHEcJ",
    ],
    [
      "share text mentioning b23.tv in title alongside official video URL",
      "【关于b23.tv短链解析-哔哩哔哩】 https://www.bilibili.com/video/av117846386416230",
      "BV1gMSgzHEcJ",
    ],
    [
      "share text without space before URL and trailing Chinese punctuation",
      `【测试视频】${VIDEO_URL}，推荐观看`,
      BVID,
    ],
    [
      "URL-first Chinese share text with AV URL",
      "https://www.bilibili.com/video/av117846386416230 推荐看这个",
      "BV1gMSgzHEcJ",
    ],
    [
      "URL-first Chinese share text with trailing Chinese punctuation",
      "https://www.bilibili.com/video/av117846386416230，推荐看这个",
      "BV1gMSgzHEcJ",
    ],
    [
      "URL-first ASCII text with BV URL",
      `${VIDEO_URL} check this out`,
      BVID,
    ],
    [
      "share text with valid emoji surrogate pair",
      "【😀AI视频-哔哩哔哩】 https://www.bilibili.com/video/av117846386416230",
      "BV1gMSgzHEcJ",
    ],
  ])("handles Chinese Bilibili share text (%s) locally without DNS", async (_label, input, expectedBvid) => {
    const result = await callVideoTool(input);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: expectedBvid });
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith(expectedBvid);
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it.each([
    `【2026年AI就已经觉醒了? 如果AI失控会有多恐怖?-哔哩哔哩】 ${SHORT_URL}`,
    `【测试视频-哔哩哔哩】${SHORT_URL}`,
    `【测试视频】 ${SHORT_URL}，推荐观看`,
    `【测试视频】 ${SHORT_URL}?from=BV1aaaaaaaaa`,
    `【测试视频】 ${SHORT_URL}?from=b23.tv`,
    `${SHORT_URL} 推荐看这个`,
    `${SHORT_URL}，推荐看这个`,
  ])("resolves embedded b23.tv short link in Chinese share text %s", async (input) => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(302, VIDEO_URL));

    const result = await callVideoTool(input);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ bvid: BVID });
    expect(getVideoInfo).toHaveBeenCalledExactlyOnceWith(BVID);
    expect(https.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["control char NUL", "【标题】\x00 https://www.bilibili.com/video/av117846386416230"],
    ["control char CRLF", `【标题】\r\n${SHORT_URL}`],
    ["LF multi-URL smuggling after direct URL", `${VIDEO_URL}/\nhttps://evil.com`],
    ["CRLF multi-URL smuggling after AV URL", "https://www.bilibili.com/video/av117846386416230/\r\nhttps://www.bilibili.com/video/av2"],
    ["HTML angle brackets", "【标题】<script> https://www.bilibili.com/video/av117846386416230"],
    ["backtick", `【标题】\`id\` ${SHORT_URL}`],
    ["backslash", `【标题】a\\b ${SHORT_URL}`],
    ["bidi override", "【标题\u202e】 https://www.bilibili.com/video/av117846386416230"],
    ["zero-width space inside AV URL", "【标题】 https://www.bilibili.com/video/av1178\u200b46386416230"],
    ["zero-width space inside b23.tv short link", "【标题】 https://b23.tv/yiv\u200bhXYz"],
    ["BOM in share text", "【标题\ufeff】 https://www.bilibili.com/video/av117846386416230"],
    ["lone UTF-16 surrogate in share text", "【标题\ud800】 https://www.bilibili.com/video/av117846386416230"],
    ["space-split ASCII b23.tv short link", "https://b23.tv/sh ort"],
    ["unsafe brace glued to video URL", "【标题】 https://www.bilibili.com/video/av117846386416230{evil}"],
    ["unsafe brace glued to short URL", `【标题】 ${SHORT_URL}{evil}`],
    ["http b23.tv in share text", "【标题】 http://b23.tv/short"],
    ["lookalike b23.tv host in share text", "【标题】 https://b23.tv.example.com/short"],
    ["b23.tv with port in share text", "【标题】 https://b23.tv:8443/short"],
    ["b23.tv with userinfo in share text", "【标题】 https://user@b23.tv/short"],
    ["empty b23.tv path in share text", "【标题】 https://b23.tv/"],
    ["b23.tv nested in another URL", `【标题】 https://evil.example/?next=${SHORT_URL}`],
    ["schemeless extra b23.tv alongside valid short link", `【标题】 b23.tv/other ${SHORT_URL}`],
    ["multiple b23.tv links", `【标题】 ${SHORT_URL} https://b23.tv/other`],
    ["b23.tv plus official video URL", `【标题】 ${SHORT_URL} ${VIDEO_URL}`],
    ["multiple official video URLs", `【对比】 ${VIDEO_URL} https://www.bilibili.com/video/av117846386416230`],
    ["official video URL with invalid av0 and BV query", "【标题】 https://www.bilibili.com/video/av0?from=BV1aaaaaaaaa"],
  ])("rejects dangerous or malformed share text (%s) before DNS or API calls", async (_label, input) => {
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

  it("reports a blocked short-link request as a network failure", async () => {
    vi.mocked(https.request).mockImplementationOnce(mockShortLinkResponse(412));
    const result = await callVideoTool(SHORT_URL);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "NETWORK_ERROR", details: { status_code: 412 } });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(getVideoInfo).not.toHaveBeenCalled();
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
