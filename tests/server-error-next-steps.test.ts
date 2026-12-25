import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as asrState from "../src/asr/state.js";
import { buildStructuredErrorPayload } from "../src/utils/error-guidance.js";
import { getMcpHandler } from "./helpers/mcp.js";

const mockGetVideoInfoWithSubtitle = vi.fn();
const mockGetVideoTranscriptData = vi.fn();
const mockGetVideoCommentsData = vi.fn();
const mockSearchBilibiliVideos = vi.fn();
const mockSearchBilibiliCreators = vi.fn();
const mockListBilibiliFavoriteVideos = vi.fn();
const mockGetBilibiliCreatorContent = vi.fn();

vi.mock("../src/bilibili/subtitle.js", () => ({
  getVideoInfoWithSubtitle: (...args: unknown[]) =>
    mockGetVideoInfoWithSubtitle(...args),
  getVideoTranscriptData: (...args: unknown[]) =>
    mockGetVideoTranscriptData(...args),
}));

vi.mock("../src/bilibili/metadata.js", () => ({
  getVideoMetadataData: vi.fn(),
}));

vi.mock("../src/bilibili/comments.js", () => ({
  getVideoCommentsData: (...args: unknown[]) =>
    mockGetVideoCommentsData(...args),
}));

vi.mock("../src/bilibili/search.js", () => ({
  searchBilibiliVideos: (...args: unknown[]) =>
    mockSearchBilibiliVideos(...args),
  searchBilibiliCreators: (...args: unknown[]) =>
    mockSearchBilibiliCreators(...args),
}));

vi.mock("../src/bilibili/favorites.js", () => ({
  listBilibiliFavoriteVideos: (...args: unknown[]) =>
    mockListBilibiliFavoriteVideos(...args),
}));

vi.mock("../src/bilibili/creator-content.js", () => ({
  getBilibiliCreatorContent: (...args: unknown[]) =>
    mockGetBilibiliCreatorContent(...args),
}));

const httpMock = vi.hoisted(() => ({
  checkLoginStatus: vi.fn(async () => ({ isLogin: false })),
}));

vi.mock("../src/bilibili/http.js", () => ({
  checkLoginStatus: httpMock.checkLoginStatus,
}));

const {
  AsrError,
  BilibiliAPIError,
  UpstreamRiskControlError,
  CommentsDisabledError,
  NetworkError,
  NoSubtitleError,
  PaidVideoError,
  TimeoutError,
  UpstreamResponseError,
} = await import("../src/utils/errors.js");

const { credentialManager } = await import("../src/utils/credentials.js");

function getCallToolHandler() {
  return getMcpHandler<
    {
      method: "tools/call";
      jsonrpc: "2.0";
      id: number;
      params: { name: string; arguments?: Record<string, unknown> };
    },
    {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    }
  >("tools/call");
}

function expectStructuredError(
  payload: Record<string, unknown>,
  code: string,
  options: { retryable: boolean; userActionRequired: boolean },
) {
  expect(payload.error).toBe(true);
  expect(payload.code).toBe(code);
  expect(typeof payload.category).toBe("string");
  expect(typeof payload.message).toBe("string");
  expect(typeof payload.message_en).toBe("string");
  expect(typeof payload.message_zh).toBe("string");
  expect(Array.isArray(payload.next_steps)).toBe(true);
  expect(Array.isArray(payload.next_steps_en)).toBe(true);
  expect(Array.isArray(payload.next_steps_zh)).toBe(true);
  expect(payload.next_steps_en).toEqual(payload.next_steps);
  expect(payload.retryable).toBe(options.retryable);
  expect(payload.user_action_required).toBe(options.userActionRequired);
}

describe("generic MCP error credential next_steps", () => {
  afterEach(() => vi.restoreAllMocks());

  it("adds code and next_steps when a content tool throws COOKIE_EXPIRED", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mockGetVideoInfoWithSubtitle.mockRejectedValueOnce(
      new BilibiliAPIError("SESSDATA=synthetic-expired-session", "COOKIE_EXPIRED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "get_video_info",
        arguments: { bvid_or_url: "BV1T6PQzQErF" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "COOKIE_EXPIRED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps).toContain(
      "Run: npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(payload.next_steps_en).toEqual(payload.next_steps);
    expect(payload.next_steps_zh.join(" ")).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(payload.message_en).toContain("QR code");
    expect(payload.next_steps_en.join(" ")).toMatch(/without restarting the MCP client.*environment variables/i);
    expect(response.content[0].text).not.toContain("synthetic-expired-session");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("SESSDATA=***"));
    expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-expired-session");
  });

  it("returns safe credential recovery guidance for authenticated search", async () => {
    mockSearchBilibiliVideos.mockRejectedValueOnce(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 2,
      params: {
        name: "search_bilibili_videos",
        arguments: { query: "MCP" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "COOKIE_EXPIRED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(JSON.stringify(payload)).not.toContain("configured");
  });

  it("returns safe credential recovery guidance for authenticated creator search", async () => {
    mockSearchBilibiliCreators.mockRejectedValueOnce(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 5,
      params: {
        name: "search_bilibili_creators",
        arguments: { query: "UP主" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "COOKIE_EXPIRED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(JSON.stringify(payload)).not.toContain("configured");
  });

  it("maps malformed search responses to a text-only upstream error", async () => {
    mockSearchBilibiliVideos.mockRejectedValueOnce(
      new UpstreamResponseError("Invalid search response"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 3,
      params: {
        name: "search_bilibili_videos",
        arguments: { query: "MCP" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "UPSTREAM_RESPONSE_INVALID", {
      retryable: false,
      userActionRequired: false,
    });
  });

  it("returns safe credential recovery guidance for authenticated favorites discovery", async () => {
    mockListBilibiliFavoriteVideos.mockRejectedValueOnce(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 4,
      params: {
        name: "list_bilibili_favorite_videos",
        arguments: {},
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "COOKIE_EXPIRED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(JSON.stringify(payload)).not.toMatch(/SESSDATA|bili_jct|DedeUserID/i);
  });

  it("returns safe credential recovery guidance for authenticated creator content", async () => {
    mockGetBilibiliCreatorContent.mockRejectedValueOnce(
      new BilibiliAPIError("Cookie expired", "COOKIE_EXPIRED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 6,
      params: {
        name: "get_bilibili_creator_content",
        arguments: { mid: 2_088_259_175, section: "videos" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "COOKIE_EXPIRED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(JSON.stringify(payload)).not.toMatch(/SESSDATA|bili_jct|DedeUserID/i);
  });

  it("returns resource-generic access guidance for Favorites access denial", async () => {
    mockListBilibiliFavoriteVideos.mockRejectedValueOnce(
      new BilibiliAPIError("Access denied", "ACCESS_DENIED"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 5,
      params: {
        name: "list_bilibili_favorite_videos",
        arguments: {},
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "ACCESS_DENIED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain("resource");
    expect(payload.next_steps_zh.join(" ")).toContain("资源");
  });
});

describe("SUBTITLE_UNAVAILABLE next steps", () => {
  const unavailableAsr = {
    status: "not_installed",
    model: null,
    device: null,
    compute_type: null,
    device_readiness: "not_ready",
    migration_status: null,
    failure_category: null,
  } satisfies asrState.LocalAsrSummary;
  const setupAsr = "npx -y @xzxzzx/bilibili-mcp@latest setup --asr";
  const asrCases = [
    { label: "not installed", asr: unavailableAsr, action: setupAsr },
    { label: "incomplete", asr: { ...unavailableAsr, status: "incomplete" }, action: setupAsr },
    {
      label: "v2 ready",
      asr: {
        status: "ready",
        model: "small",
        device: "cpu",
        compute_type: "int8",
        device_readiness: "ready",
        migration_status: "completed",
        failure_category: null,
      },
      action: "fallback_to_asr: true",
    },
    {
      label: "v1 migration pending",
      asr: {
        ...unavailableAsr,
        status: "ready",
        model: "base",
        device_readiness: "migration_pending",
        migration_status: "pending",
      },
      action: "fallback_to_asr: true",
    },
  ] satisfies { label: string; asr: asrState.LocalAsrSummary; action: string }[];

  beforeEach(() => {
    vi.stubEnv("BILIBILI_SESSDATA", undefined);
    vi.stubEnv("BILIBILI_BILI_JCT", undefined);
    vi.stubEnv("BILIBILI_DEDEUSERID", undefined);
    vi.spyOn(credentialManager, "loadFromFile").mockReturnValue(null);
    httpMock.checkLoginStatus.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    credentialManager.clearCredentials();
  });

  async function callTranscript(arguments_: Record<string, unknown> = {}) {
    mockGetVideoTranscriptData.mockRejectedValueOnce(
      new NoSubtitleError("No subtitles; SESSDATA=synthetic-upstream-session"),
    );

    const response = await getCallToolHandler()({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "get_video_transcript",
        arguments: { bvid_or_url: "BV1T6PQzQErF", ...arguments_ },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, "SUBTITLE_UNAVAILABLE", {
      retryable: false,
      userActionRequired: true,
    });
    expect(response.content[0].text).not.toContain("synthetic-upstream-session");
    expect(response.content[0].text).not.toMatch(/synthetic-local-(session|jct)|123456789/);
    expect(httpMock.checkLoginStatus).not.toHaveBeenCalled();
    return payload;
  }

  function configureCredentials() {
    vi.stubEnv("BILIBILI_SESSDATA", "synthetic-local-session");
    vi.stubEnv("BILIBILI_BILI_JCT", "synthetic-local-jct");
    vi.stubEnv("BILIBILI_DEDEUSERID", "123456789");
  }

  describe.each(asrCases)("$label", ({ asr, action }) => {
    beforeEach(() => {
      vi.spyOn(asrState, "buildLocalAsrSummary").mockReturnValue(asr);
    });

    it.each([false, true])("prioritizes QR login without credentials (AI excluded: %s)", async (excludeAi) => {
      const payload = await callTranscript({ exclude_ai_subtitles: excludeAi });

      expect(payload.next_steps_en[0]).toMatch(/sign in/i);
      expect(payload.next_steps_en.join(" ")).toContain("npx -y @xzxzzx/bilibili-mcp@latest setup");
      expect(payload.next_steps_en.join(" ")).toContain("QR code");
      expect(payload.next_steps_zh[0]).toMatch(/登录/);
      expect(payload.next_steps_zh.join(" ")).toContain("扫码");
      expect(payload.next_steps_en.join(" ")).toContain("fallback_to_description: true");
      expect(payload.next_steps_zh.join(" ")).toContain("fallback_to_description: true");
      expect(payload.next_steps_en.join(" ")).not.toContain(action);
      expect(payload.next_steps_zh.join(" ")).not.toContain(action);
      if (excludeAi) {
        expect(payload.next_steps_en.join(" ")).toContain("exclude_ai_subtitles: false");
        expect(payload.next_steps_zh.join(" ")).toContain("exclude_ai_subtitles: false");
      }
    });

    it.each([false, true])("recommends the local ASR action with credentials (AI excluded: %s)", async (excludeAi) => {
      configureCredentials();
      const payload = await callTranscript({ exclude_ai_subtitles: excludeAi });
      const stepsEn = payload.next_steps_en.join(" ");
      const stepsZh = payload.next_steps_zh.join(" ");

      expect(payload.next_steps_en[0]).toContain(action);
      expect(payload.next_steps_zh[0]).toContain(action);
      expect(stepsEn).not.toMatch(/sign in|QR code|Cookie/);
      expect(stepsZh).not.toMatch(/登录|扫码|Cookie/);
      if (action === setupAsr) {
        expect(stepsEn).toContain("outside MCP");
        expect(stepsZh).toContain("MCP 外的终端");
        expect(stepsEn).not.toContain("fallback_to_asr: true");
        expect(stepsZh).not.toContain("fallback_to_asr: true");
      } else {
        expect(stepsEn).not.toContain(setupAsr);
        expect(stepsZh).not.toContain(setupAsr);
      }
      expect(stepsEn).toContain("fallback_to_description: true");
      expect(stepsZh).toContain("fallback_to_description: true");
      if (excludeAi) {
        expect(stepsEn).toMatch(/AI subtitles were excluded.*exclude_ai_subtitles: false/);
        expect(stepsZh).toMatch(/已排除.*AI 字幕.*exclude_ai_subtitles: false/);
      } else {
        expect(stepsEn).not.toContain("exclude_ai_subtitles: false");
        expect(stepsZh).not.toContain("exclude_ai_subtitles: false");
      }
    });
  });

  it.each([
    { query: "keyword" },
    { include_timestamps: true },
    { start_seconds: 2 },
    { end_seconds: 20 },
    { fallback_to_description: true, query: "keyword" },
  ])("omits description fallback for %j", async (args) => {
    configureCredentials();
    vi.spyOn(asrState, "buildLocalAsrSummary").mockReturnValue(unavailableAsr);
    const payload = await callTranscript(args);

    expect(payload.next_steps_en[0]).toContain(setupAsr);
    expect(payload.next_steps_en.join(" ")).not.toContain("fallback_to_description");
    expect(payload.next_steps_zh.join(" ")).not.toContain("fallback_to_description");
  });

  it("omits description fallback for a timestamped request without credentials", async () => {
    vi.spyOn(asrState, "buildLocalAsrSummary").mockReturnValue(unavailableAsr);
    const payload = await callTranscript({ include_timestamps: true });

    expect(payload.next_steps_en[0]).toMatch(/sign in/i);
    expect(payload.next_steps_en.join(" ")).not.toContain("fallback_to_description");
    expect(payload.next_steps_zh.join(" ")).not.toContain("fallback_to_description");
  });

  it("defaults to QR login when constructed without local context", () => {
    const payload = buildStructuredErrorPayload(new NoSubtitleError("No subtitles"));

    expect(payload.next_steps_en[0]).toMatch(/sign in/i);
    expect(payload.next_steps_en.join(" ")).toContain("QR code");
    expect(payload.next_steps_zh.join(" ")).toContain("扫码");
    expect(payload.next_steps_en.join(" ")).not.toContain("fallback_to_description");
    expect(payload.next_steps_zh.join(" ")).not.toContain("fallback_to_description");
  });
});

describe("structured MCP error categories", () => {
  it("explains standard Fake-IP DNS and lets the user choose a safe remedy", async () => {
    mockGetVideoTranscriptData.mockRejectedValueOnce(
      new AsrError(
        "ASR_FAKE_IP_DNS",
        "safe bounded Fake-IP diagnosis",
      ),
    );
    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 29,
      params: {
        name: "get_video_transcript",
        arguments: { bvid_or_url: "BV1T6PQzQErF", force_asr: true },
      },
    });
    const payload = JSON.parse(response.content[0].text);
    const rendered = JSON.stringify(payload);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "ASR_FAKE_IP_DNS", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.category).toBe("network");
    expect(response).not.toHaveProperty("structuredContent");

    const guidanceEn = `${payload.message_en} ${payload.next_steps_en.join(" ")}`;
    const guidanceZh = `${payload.message_zh} ${payload.next_steps_zh.join(" ")}`;
    expect(guidanceEn).toMatch(
      /198\.18\.0\.0\/15.*placeholder.*not the real public Bilibili audio CDN.*vary.*user.*domain.*cache.*time/is,
    );
    expect(guidanceZh).toMatch(
      /198\.18\.0\.0\/15.*占位.*不是真实的 Bilibili 音频 CDN 公网地址.*用户.*域名.*缓存.*时间.*不同/is,
    );
    expect(guidanceEn).toMatch(
      /stopped.*local.*private.*special-use.*not.*Cookie.*ASR model.*BVID.*ordinary temporary playback/is,
    );
    expect(guidanceZh).toMatch(
      /停止.*本地.*私有.*特殊用途.*通常不是.*Cookie.*ASR 模型.*BVID.*普通的临时播放/is,
    );
    expect(guidanceEn).toMatch(
      /recommended.*keep TUN.*rule mode.*current active config.*\+\.bilivideo\.com.*\+\.bilivideo\.cn.*fake-ip-filter.*save.*reload.*restart the proxy kernel.*retry ASR/is,
    );
    expect(guidanceZh).toMatch(
      /推荐.*保留 TUN.*规则模式.*当前生效的配置.*\+\.bilivideo\.com.*\+\.bilivideo\.cn.*fake-ip-filter.*保存.*重新加载.*重启代理内核.*重试 ASR/is,
    );
    expect(guidanceEn).toMatch(/only those domains.*real IP.*other TUN.*rules.*unchanged/is);
    expect(guidanceZh).toMatch(/仅.*这些域名.*真实 IP.*其他 TUN.*规则.*不变/is);
    expect(guidanceEn).toMatch(/redir-host.*real public IP DNS.*changes.*DNS behavior.*retry ASR/is);
    expect(guidanceZh).toMatch(/redir-host.*真实公网 IP DNS.*改变.*DNS 行为.*重试 ASR/is);
    expect(guidanceEn).toMatch(
      /Human Subtitle.*Bilibili AI Subtitle.*video description.*Local ASR Transcript.*unavailable/is,
    );
    expect(guidanceZh).toMatch(
      /人工字幕.*Bilibili AI 字幕.*视频简介.*无法获得本地 ASR 转录/is,
    );
    expect(guidanceEn).toMatch(/list these choices.*wait.*explicit choice/is);
    expect(guidanceZh).toMatch(/列出这些方案.*等待.*明确选择/is);
    expect(guidanceEn).toMatch(/do not.*close TUN.*edit.*proxy config.*public DoH.*blindly retry/is);
    expect(guidanceZh).toMatch(/不要.*关闭 TUN.*修改.*代理配置.*公共 DoH.*盲目重试/is);
    expect(rendered).toContain("Do not allowlist 198.18.0.0/15");
    expect(rendered).not.toMatch(/SESSDATA|bili_jct|DedeUserID|token=|audio\.m4s|Authorization/i);
  });

  it.each([
    ["ASR_NOT_READY", false, true],
    ["ASR_AUDIO_UNAVAILABLE", true, false],
    ["ASR_LIMIT_EXCEEDED", false, true],
    ["ASR_RANGE_UNSUPPORTED", false, true],
    ["ASR_BUDGET_EXCEEDED", false, true],
    ["ASR_BUSY", true, false],
    ["ASR_TRANSCRIPTION_TIMEOUT", true, false],
    ["ASR_TRANSCRIPTION_FAILED", true, false],
    ["ASR_OUTPUT_INVALID", false, false],
  ] as const)("maps %s to bounded bilingual runtime guidance", async (code, retryable, userActionRequired) => {
    mockGetVideoTranscriptData.mockRejectedValueOnce(
      new AsrError(code, `safe ${code}`, retryable),
    );
    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 30,
      params: {
        name: "get_video_transcript",
        arguments: { bvid_or_url: "BV1T6PQzQErF", fallback_to_asr: true },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expectStructuredError(payload, code, { retryable, userActionRequired });
    expect(JSON.stringify(payload)).not.toMatch(/SESSDATA|bili_jct|DedeUserID|token=|audio\.m4s/i);
  });

  it("recommends fallback_to_asr: true or a narrower interval rather than force_asr: true on ASR_BUDGET_EXCEEDED", () => {
    const payload = buildStructuredErrorPayload(
      new AsrError("ASR_BUDGET_EXCEEDED", "Automatic recognition exceeds the local budget."),
    );
    expectStructuredError(payload, "ASR_BUDGET_EXCEEDED", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.next_steps_en.join(" ")).toContain("fallback_to_asr: true");
    expect(payload.next_steps_en.join(" ")).toMatch(/start_seconds.*end_seconds/);
    expect(payload.next_steps_zh.join(" ")).toContain("fallback_to_asr: true");
    expect(payload.next_steps_zh.join(" ")).toMatch(/start_seconds.*end_seconds/);
    expect(JSON.stringify(payload)).not.toContain("force_asr");

    const chapterPayload = buildStructuredErrorPayload(
      new AsrError("ASR_BUDGET_EXCEEDED", "Over Smart budget.", false, undefined, {
        budget_seconds: 120,
        requested_seconds: 900,
        suggested_chapters: [{ title: "模型量化", start_seconds: 0, end_seconds: 90 }],
      }),
    );
    expect(chapterPayload.details).toEqual({
      budget_seconds: 120,
      requested_seconds: 900,
      suggested_chapters: [{ title: "模型量化", start_seconds: 0, end_seconds: 90 }],
    });
    expect(chapterPayload.next_steps_en.join(" ")).toContain("details.suggested_chapters");
    expect(chapterPayload.next_steps_zh.join(" ")).toContain("details.suggested_chapters");
    expect(JSON.stringify(chapterPayload)).not.toContain("force_asr");

    const rangePayload = buildStructuredErrorPayload(
      new AsrError("ASR_BUDGET_EXCEEDED", "Over Smart budget.", false, undefined, {
        budget_seconds: 120,
        requested_seconds: 900,
        suggested_ranges: [
          { start_seconds: 0, end_seconds: 110 },
          { start_seconds: 110, end_seconds: 220 },
        ],
      }),
    );
    expect(rangePayload.details?.suggested_ranges).toHaveLength(2);
    expect(rangePayload.next_steps_en.join(" ")).toContain("details.suggested_ranges");
    expect(rangePayload.next_steps_zh.join(" ")).toContain("details.suggested_ranges");
    expect(JSON.stringify(rangePayload)).not.toContain("force_asr");
  });

  it("maps handler validation errors to VALIDATION_ERROR", async () => {
    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "get_video_comments",
        arguments: { bvid_or_url: "BV1T6PQzQErF", limit: 51 },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "VALIDATION_ERROR", {
      retryable: false,
      userActionRequired: true,
    });
    expect(payload.message).toBe("Comment limit must be between 1 and 50");
  });

  it.each([
    {
      name: "network failures",
      error: new NetworkError(
        "HTTP 503: Service Unavailable",
        undefined,
        "https://api.bilibili.com/x",
        503,
      ),
      code: "NETWORK_ERROR",
      retryable: true,
      userActionRequired: false,
      zhNeedle: "网络",
    },
    {
      name: "network timeouts",
      error: new TimeoutError("Request timeout: 30000ms", 30000),
      code: "NETWORK_TIMEOUT",
      retryable: true,
      userActionRequired: false,
      zhNeedle: "超时",
    },
    {
      name: "API rate limits",
      error: new NetworkError(
        "HTTP 429: Too Many Requests",
        undefined,
        "https://api.bilibili.com/x",
        429,
      ),
      code: "API_RATE_LIMITED",
      retryable: true,
      userActionRequired: true,
      zhNeedle: "频率",
    },
    {
      name: "access denied API errors",
      error: new BilibiliAPIError("Access denied", "ACCESS_DENIED"),
      code: "ACCESS_DENIED",
      retryable: false,
      userActionRequired: true,
      zhNeedle: "访问",
    },
    {
      name: "paid videos",
      error: new PaidVideoError("Paid video"),
      code: "PAID_VIDEO",
      retryable: false,
      userActionRequired: true,
      zhNeedle: "付费",
    },
    {
      name: "disabled comments",
      error: new CommentsDisabledError("Comments disabled"),
      code: "COMMENTS_DISABLED",
      retryable: false,
      userActionRequired: false,
      zhNeedle: "评论",
    },
  ])(
    "returns structured guidance for $name",
    async ({ error, code, retryable, userActionRequired, zhNeedle }) => {
      mockGetVideoInfoWithSubtitle.mockRejectedValueOnce(error);

      const handler = getCallToolHandler();
      const response = await handler({
        method: "tools/call",
        jsonrpc: "2.0",
        id: 1,
        params: {
          name: "get_video_info",
          arguments: { bvid_or_url: "BV1T6PQzQErF" },
        },
      });
      const payload = JSON.parse(response.content[0].text);

      expect(response.isError).toBe(true);
      expectStructuredError(payload, code, { retryable, userActionRequired });
      expect(payload.next_steps_zh.join(" ")).toContain(zhNeedle);
    },
  );

  it("maps comments-disabled errors from get_video_comments to COMMENTS_DISABLED", async () => {
    mockGetVideoCommentsData.mockRejectedValueOnce(
      new CommentsDisabledError("Comments disabled"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "get_video_comments",
        arguments: { bvid_or_url: "BV1T6PQzQErF" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "COMMENTS_DISABLED", {
      retryable: false,
      userActionRequired: false,
    });
    expect(payload.next_steps_zh.join(" ")).toContain("评论");
  });

  it("maps generic Bilibili API errors to BILIBILI_API_ERROR", async () => {
    mockGetVideoInfoWithSubtitle.mockRejectedValueOnce(
      new BilibiliAPIError("Bilibili returned an error", "API_ERROR"),
    );

    const handler = getCallToolHandler();
    const response = await handler({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "get_video_info",
        arguments: { bvid_or_url: "BV1T6PQzQErF" },
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "BILIBILI_API_ERROR", {
      retryable: false,
      userActionRequired: false,
    });
    expect(payload.details).toEqual({ api_code: "API_ERROR" });
  });
});

describe("check_bilibili_credentials network errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns NETWORK_ERROR when checkLoginStatus rejects with NetworkError", async () => {
    vi.spyOn(credentialManager, "getCredentialSource").mockReturnValue("env");
    vi.spyOn(credentialManager, "getShadowedSources").mockReturnValue([]);
    const asr = asrState.buildLocalAsrSummary(() => ({ kind: "not_installed" }));
    vi.spyOn(asrState, "buildLocalAsrSummary").mockReturnValue(asr);
    httpMock.checkLoginStatus.mockRejectedValueOnce(new NetworkError("Network request failed"));

    const response = await getCallToolHandler()({
      method: "tools/call",
      jsonrpc: "2.0",
      id: 1,
      params: {
        name: "check_bilibili_credentials",
        arguments: {},
      },
    });
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expectStructuredError(payload, "NETWORK_ERROR", {
      retryable: true,
      userActionRequired: false,
    });
    expect(JSON.stringify(payload)).not.toMatch(/SESSDATA|bili_jct|DedeUserID/i);
  });
});


it.each([
  [new UpstreamRiskControlError("search", { kind: "risk_352" }), { endpoint_family: "search", api_code: -352 }, /-352/],
  [new UpstreamRiskControlError("comments", { kind: "http_412" }), { endpoint_family: "comments", status_code: 412 }, /412/],
  [new UpstreamRiskControlError("video", { kind: "cooldown", retryAfterSeconds: 15 }), { endpoint_family: "video", retry_after_seconds: 15 }, /15/],
] as const)("maps upstream risk to non-retryable bilingual guidance", (error, details, cue) => {
  const payload = buildStructuredErrorPayload(error);
  expect(payload).toMatchObject({
    code: "UPSTREAM_RISK_CONTROL",
    category: "rate_limit",
    retryable: false,
    user_action_required: true,
    details,
  });
  expect(payload.message_en).toMatch(cue);
  expect(payload.message_zh).toMatch(cue);
  expect(payload.next_steps_en).toHaveLength(1);
  expect(payload.next_steps_zh).toHaveLength(1);
  expect(payload.next_steps).toEqual(payload.next_steps_en);
});
