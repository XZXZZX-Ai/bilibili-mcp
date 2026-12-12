// 字幕处理逻辑
import { CREDENTIAL_EXPIRED_RECOVERY_EN } from "../utils/credential-guidance.js";
import { getVideoSubtitle, getSubtitleContent, checkLoginStatus, matchPartIdentity, resolvePartCid } from "./client.js";
import type { AsrProgressObserver } from "../asr/progress.js";
import { providerIdentity, readAsrProvider } from "../asr/provider.js";
import { transcribeVideoPart } from "../asr/transcription.js";
import { extractBVId } from "../utils/bvid.js";
import { cacheManager } from "../utils/cache.js";
import { credentialManager, type CredentialScope } from "../utils/credentials.js";
import {
  sessionTranscriptCache,
  type ResolvedPart,
  type TranscriptResolution,
  type TranscriptTrack,
} from "./session-transcript-cache.js";
import {
  AsrError,
  BilibiliAPIError,
  NoSubtitleError,
  ResourceLimitError,
} from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { SECURITY_LIMITS, utf8ByteLength } from "../security/limits.js";
import {
  createAbortError,
  getOperationSignal,
  runWithOperationSignal,
  throwIfAborted,
} from "../security/operation-context.js";
import { boundedRemoteText } from "../utils/bounded-text.js";
import { assessAiSubtitleIntegrity, trustedPartDurationSeconds } from "./subtitle-integrity.js";
import type {
  BilibiliSubtitleItem,
  PartInfo,
  SubtitleBodyItem,
  TranscriptMatch,
  TranscriptSearchOptions,
  VideoTranscriptData,
} from "./types.js";


export interface SubtitleData {
  data_source: "subtitle" | "ai_subtitle" | "description";
  video_info: {
    title: string;
    description: string;
    tags: string[];
    subtitle_text?: string;
    pubdate?: string;  // ISO 8601 格式的发布日期
    pubdate_timestamp?: number;  // Unix 时间戳
  };
}

/**
 * 字幕语言优先级
 */
const LANGUAGE_PRIORITY = ["zh-Hans", "ai-zh", "zh-CN", "zh-Hant", "en"];
const MAX_SUBTITLE_BODY_ITEMS = 5_000;
const MAX_SUBTITLE_TEXT_LENGTH = 500_000;

/**
 * 将 Unix 时间戳转换为 ISO 8601 格式日期字符串
 */
function formatPublishDate(timestamp: number): string {
  const date = new Date(timestamp * 1000); // B站返回的是秒级时间戳
  return date.toISOString();
}

/**
 * 字幕列表为空时验证登录状态，未登录则抛出 COOKIE_EXPIRED。
 */
async function verifyLoginForEmptySubtitles(bvid: string): Promise<void> {
  logger.warn(
    "Video returned no subtitles; verifying login status",
    { bvid },
    { type: "subtitle" },
  );
  const { isLogin } = await checkLoginStatus();
  if (!isLogin) {
    throw new BilibiliAPIError(
      `Video ${bvid} returned an empty subtitle list and current Bilibili credentials are not logged in. ${CREDENTIAL_EXPIRED_RECOVERY_EN}`,
      'COOKIE_EXPIRED',
      undefined,
      { code: -101, bvid }
    );
  }
}



/**
 * 判断字幕是否为 Bilibili AI 识别字幕（任意 ai-* 语言，如 ai-zh/ai-en/ai-ja）。
 * transcript 与 video-info 两个流程共用此分类：data_source、排除与双读均以它为准。
 */
function isAiSubtitle(subtitle: BilibiliSubtitleItem): boolean {
  return subtitle.lan.startsWith("ai-");
}

/**
 * 选择最佳字幕语言
 */
function selectBestSubtitle(
  subtitles: BilibiliSubtitleItem[],
  preferredLang?: string,
): BilibiliSubtitleItem {
  // 如果用户指定了偏好语言，优先使用
  if (preferredLang) {
    const preferred = subtitles.find((s) => s.lan === preferredLang || s.lan_doc.includes(preferredLang));
    if (preferred) {
      return preferred;
    }
  }

  // 按优先级选择
  for (const lang of LANGUAGE_PRIORITY) {
    const subtitle = subtitles.find((s) => s.lan === lang || s.lan.includes(lang));
    if (subtitle) {
      return subtitle;
    }
  }

  // 如果没有匹配的语言，返回第一个
  return subtitles[0];
}

/**
 * 格式化秒数为 HH:MM:SS 字符串
 */
function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * 按时间范围过滤 Subtitle Segments。
 * start-only: segments where to >= startSeconds
 * end-only: segments where from <= endSeconds
 * both: overlap (to >= startSeconds AND from <= endSeconds)
 */
function filterSegmentsByRange(
  body: SubtitleBodyItem[],
  startSeconds?: number,
  endSeconds?: number,
): SubtitleBodyItem[] {
  return body.filter((seg) => {
    if (startSeconds !== undefined && seg.to < startSeconds) return false;
    if (endSeconds !== undefined && seg.from > endSeconds) return false;
    return true;
  });
}

/**
 * 合并字幕内容为文本
 */
function mergeSubtitleText(
  body: SubtitleBodyItem[],
  includeTimestamps?: boolean,
): string {
  if (body.length > MAX_SUBTITLE_BODY_ITEMS) {
    throw new Error("Subtitle body item count exceeds maximum limit");
  }

  const parts: string[] = [];
  let totalLength = 0;

  for (const item of body) {
    const content = item.content ?? "";
    const line = includeTimestamps
      ? `[${formatTimestamp(item.from)} --> ${formatTimestamp(item.to)}] ${content}`
      : content;
    totalLength += line.length;
    if (parts.length > 0) {
      totalLength += 1;
    }
    if (totalLength > MAX_SUBTITLE_TEXT_LENGTH) {
      throw new Error("Subtitle text exceeds maximum length");
    }
    parts.push(line);
  }

  return parts.join("\n");
}

/**
 * 在过滤后的字幕段中搜索关键词，返回 Transcript Match 列表和紧凑 transcript。
 */
function searchTranscript(
  body: SubtitleBodyItem[],
  query: string,
  maxMatches: number,
  contextSegments: number,
  sourceUrl: string,
  buildEnvelope: (
    transcript: string,
    matches: TranscriptMatch[],
    totalMatches: number,
  ) => VideoTranscriptData,
): {
  matches: TranscriptMatch[];
  totalMatches: number;
  compactTranscript: string;
} {
  if (body.length > MAX_SUBTITLE_BODY_ITEMS) {
    throw new Error("Subtitle body item count exceeds maximum limit");
  }

  const lowerQuery = query.toLowerCase();
  const matchIndices: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i].content.toLowerCase().includes(lowerQuery)) {
      matchIndices.push(i);
    }
  }

  const totalMatches = matchIndices.length;
  const limited = matchIndices.slice(0, maxMatches);

  const matches: TranscriptMatch[] = [];
  const contextIndices = new Set<number>();

  for (const idx of limited) {
    const hit = body[idx];
    const start = Math.max(0, idx - contextSegments);
    const end = Math.min(body.length - 1, idx + contextSegments);

    const timestampUrl = new URL(sourceUrl);
    timestampUrl.searchParams.set("t", String(hit.from));

    const context = mergeSubtitleText(body.slice(start, end + 1), true);
    const candidate: TranscriptMatch = {
      start_seconds: hit.from,
      end_seconds: hit.to,
      content: hit.content,
      context,
      timestamp_url: timestampUrl.toString(),
    };

    const newIndices: number[] = [];
    for (let j = start; j <= end; j++) {
      if (contextIndices.has(j)) continue;
      newIndices.push(j);
    }
    const tentativeIndices = new Set(contextIndices);
    for (const contextIndex of newIndices) tentativeIndices.add(contextIndex);
    const tentativeCompactBody = [...tentativeIndices]
      .sort((left, right) => left - right)
      .map((contextIndex) => body[contextIndex]);
    const tentativeTranscript = mergeSubtitleText(tentativeCompactBody, true);
    const tentativeMatches = [...matches, candidate];
    const exactSearchBytes = utf8ByteLength(JSON.stringify(
      buildEnvelope(tentativeTranscript, tentativeMatches, totalMatches),
    ));
    if (exactSearchBytes > SECURITY_LIMITS.transcriptSearchBytes) {
      break;
    }

    matches.push(candidate);
    for (const contextIndex of newIndices) {
      contextIndices.add(contextIndex);
    }
  }

  const sortedIndices = [...contextIndices].sort((a, b) => a - b);
  const compactBody = sortedIndices.map((idx) => body[idx]);

  return {
    matches,
    totalMatches,
    compactTranscript: mergeSubtitleText(compactBody, true),
  };
}

/**
 * 构建 Part-aware Bilibili 浏览器源 URL。
 * 单 P 视频不附加 `p`；多 P 视频附加 `p=<resolved page>`。
 * 保留 extractBVId 返回的精确大小写。
 */
function buildTranscriptSourceUrl(
  bvid: string,
  pages: PartInfo[],
  resolvedPage: number,
): string {
  const url = new URL(`https://www.bilibili.com/video/${bvid}/`);
  if (pages.length > 1) {
    url.searchParams.set("p", String(resolvedPage));
  }
  return url.toString();
}

function ensureCredentialScope(scope: CredentialScope): void {
  if (credentialManager.getCredentialScope() !== scope) throw createAbortError();
}

async function readPart(
  scope: CredentialScope,
  bvid: string,
  bvidOrUrl: string,
  page: number | undefined,
  signal: AbortSignal | undefined,
): Promise<ResolvedPart> {
  throwIfAborted(signal);
  const part = sessionTranscriptCache.getPart(scope, bvid, page)
    ?? await runWithOperationSignal(signal, () => resolvePartCid(bvidOrUrl, page));
  throwIfAborted(signal);
  ensureCredentialScope(scope);
  return part;
}

function subtitleKey(
  scope: CredentialScope,
  bvid: string,
  cid: number,
  preferredLang?: string,
  excludeAiSubtitles?: boolean,
): string {
  return JSON.stringify([scope, bvid, cid, preferredLang ?? "", Boolean(excludeAiSubtitles)]);
}

async function readSubtitles(
  bvid: string,
  { cid, pages, videoData }: ResolvedPart,
  preferredLang?: string,
  excludeAiSubtitles?: boolean,
): Promise<TranscriptResolution> {
  const data = await getVideoSubtitle(bvid, cid);
  const subtitles = data?.subtitle?.subtitles ?? [];
  if (subtitles.length === 0) {
    await verifyLoginForEmptySubtitles(bvid);
    return { kind: "absent", reason: `Video ${bvid} has no subtitles available` };
  }

  const candidates = excludeAiSubtitles
    ? subtitles.filter((subtitle) => !isAiSubtitle(subtitle))
    : subtitles;
  if (candidates.length === 0) {
    return {
      kind: "absent",
      reason: `Video ${bvid} has only AI subtitles and exclude_ai_subtitles is enabled`,
    };
  }

  const best = selectBestSubtitle(candidates, preferredLang);
  const { body = [] } = (await getSubtitleContent(best.subtitle_url)) ?? {};
  if (body.length === 0) {
    return { kind: "absent", reason: `Subtitle body is empty for video ${bvid}` };
  }

  const ai = isAiSubtitle(best);
  if (ai) {
    const second = await getSubtitleContent(best.subtitle_url);
    const assessment = assessAiSubtitleIntegrity(
      body,
      second?.body ?? [],
      best.lan,
      trustedPartDurationSeconds(cid, pages, videoData),
    );
    if (!assessment.usable) {
      return { kind: "absent", reason: `AI subtitle ${bvid} ${assessment.reason}` };
    }
  }

  return {
    kind: "track",
    track: { segments: body, dataSource: ai ? "ai_subtitle" : "subtitle", language: best.lan },
  };
}

export async function getVideoTranscriptData(
  bvidOrUrl: string,
  preferredLang?: string,
  fallbackToDescription?: boolean,
  page?: number,
  includeTimestamps?: boolean,
  startSeconds?: number,
  endSeconds?: number,
  searchOptions?: TranscriptSearchOptions,
  fallbackToAsr?: boolean,
  excludeAiSubtitles?: boolean,
  forceAsr?: boolean,
  callerSignal?: AbortSignal,
  onProgress?: AsrProgressObserver,
): Promise<VideoTranscriptData> {
  const signal = getOperationSignal(callerSignal);
  throwIfAborted(signal);
  const bvid = extractBVId(bvidOrUrl);
  const wantsTimedOutput = includeTimestamps || startSeconds !== undefined || endSeconds !== undefined;
  const wantsSearch = searchOptions !== undefined;
  const scope = credentialManager.getCredentialScope();
  const part = await readPart(scope, bvid, bvidOrUrl, page, signal);
  ensureCredentialScope(scope);
  const { cid, pages, videoData } = part;
  const title = boundedRemoteText(videoData.title, 512);
  const description = boundedRemoteText(videoData.desc, 20_000);
  const resolvedPage = page ?? matchPartIdentity(videoData.cid, pages, videoData.title).page;
  const sourceUrl = buildTranscriptSourceUrl(bvid, pages, resolvedPage);

  const requireSpeechTiming = () => {
    if (wantsTimedOutput || wantsSearch) throw new AsrError("ASR_TIMING_UNSUPPORTED", "Speech timing required.");
  };
  const buildSegmentResult = (
    { segments: body, dataSource, language, asr, text }: TranscriptTrack,
  ): VideoTranscriptData => {
    if (asr?.timing === "fixed_window" || asr?.timing === "untimed") requireSpeechTiming();
    const filteredBody = filterSegmentsByRange(body, startSeconds, endSeconds);

    if (searchOptions) {
      const { query, max_matches, context_segments } = searchOptions;
      const buildSearchResult = (
        transcript: string,
        matches: TranscriptMatch[],
        totalMatches: number,
      ): VideoTranscriptData => ({
        bvid,
        data_source: dataSource,
        ...(asr && { asr }),
        language,
        transcript,
        title,
        source_url: sourceUrl,
        page: resolvedPage,
        query,
        total_matches: totalMatches,
        returned_matches: matches.length,
        truncated: totalMatches > matches.length,
        matches,
      });
      const { matches, totalMatches, compactTranscript } = searchTranscript(
        filteredBody,
        query,
        max_matches,
        context_segments,
        sourceUrl,
        buildSearchResult,
      );
      const result = buildSearchResult(
        compactTranscript,
        matches,
        totalMatches,
      );
      if (
        utf8ByteLength(JSON.stringify(result)) >
        SECURITY_LIMITS.transcriptSearchBytes
      ) {
        throw new ResourceLimitError(
          "Transcript search result exceeded its byte limit",
          "transcript_search_result",
          SECURITY_LIMITS.transcriptSearchBytes,
        );
      }
      return result;
    }

    return {
      bvid,
      data_source: dataSource,
      ...(asr && { asr }),
      language,
      transcript: text ?? mergeSubtitleText(filteredBody, includeTimestamps),
      title,
      source_url: sourceUrl,
      page: resolvedPage,
    };
  };

  const buildDescriptionFallback = (reason: string): VideoTranscriptData => {
    if (!fallbackToDescription || wantsSearch || wantsTimedOutput) {
      const suffix = wantsSearch
        ? "; description fallback is incompatible with keyword search"
        : wantsTimedOutput
          ? "; description fallback is incompatible with timestamps or range"
          : "";
      throw new NoSubtitleError(`${reason}${suffix}`);
    }
    return {
      bvid,
      data_source: "description",
      transcript: description,
      title,
      source_url: sourceUrl,
      page: resolvedPage,
    };
  };

  const key = subtitleKey(scope, bvid, cid, preferredLang, excludeAiSubtitles);
  const recognitionKey = (identity: string) => JSON.stringify([key, "asr", identity]);
  let reason = "ASR was explicitly requested with force_asr: true";
  if (!forceAsr) {
    if (fallbackToAsr) {
      const cached = sessionTranscriptCache.get(key)
        ?? sessionTranscriptCache.get(recognitionKey(providerIdentity(readAsrProvider())));
      if (cached) return buildSegmentResult(cached);
    }
    const resolved = await sessionTranscriptCache.resolve(
      key, scope, bvid, part,
      () => readSubtitles(bvid, part, preferredLang, excludeAiSubtitles),
      signal,
    );
    ensureCredentialScope(scope);
    if (resolved.kind === "track") {
      return buildSegmentResult(resolved.track);
    }
    reason = resolved.reason;
    if (!fallbackToAsr) return buildDescriptionFallback(reason);
  }

  const provider = readAsrProvider();
  const asrKey = recognitionKey(providerIdentity(provider));
  const full = sessionTranscriptCache.get(asrKey);
  if (full) return buildSegmentResult(full);
  if (provider.kind === "funasr" ||
      (provider.kind === "service" && (provider.format === "json" || startSeconds !== undefined || endSeconds !== undefined))) {
    requireSpeechTiming();
  }
  const resolved = await sessionTranscriptCache.resolve(
    asrKey, scope, bvid, part,
    async (sharedSignal, report, rekey) => {
      const durationSeconds = trustedPartDurationSeconds(cid, pages, videoData);
      if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          "The selected Part has no trustworthy duration metadata.",
        );
      }
      const asr = await transcribeVideoPart(
        { bvid, cid, durationSeconds },
        { provider, onMigrated: (identity) => rekey(recognitionKey(identity)) },
        sharedSignal, report,
      );
      if (!asr) {
        return { kind: "absent", reason: "Bilibili returned no valid audio-only representation" };
      }
      return { kind: "track", track: { ...asr, dataSource: "asr" } };
    },
    signal,
    onProgress,
  );
  ensureCredentialScope(scope);
  if (resolved.kind === "absent") {
    return buildDescriptionFallback(reason + "; " + resolved.reason);
  }
  return buildSegmentResult(resolved.track);
}

export async function getVideoInfoWithSubtitle(
  bvidOrUrl: string,
  preferredLang?: string,
  page?: number,
  excludeAiSubtitles?: boolean,
): Promise<SubtitleData> {
  const signal = getOperationSignal();
  throwIfAborted(signal);
  const bvid = extractBVId(bvidOrUrl);
  const scope = credentialManager.getCredentialScope();
  const cacheKey = cacheManager.generateKey("video", scope, bvid, preferredLang, page, Boolean(excludeAiSubtitles));
  const cached = cacheManager.getVideoInfo(cacheKey);
  if (cached) return cached;

  const part = await readPart(scope, bvid, bvidOrUrl, page, signal);
  ensureCredentialScope(scope);
  const { videoData, cid } = part;
  const key = subtitleKey(scope, bvid, cid, preferredLang, excludeAiSubtitles);
  const resolved = await sessionTranscriptCache.resolve(
    key, scope, bvid, part,
    () => readSubtitles(bvid, part, preferredLang, excludeAiSubtitles),
    signal,
  );
  ensureCredentialScope(scope);

  const { title, desc, tag, pubdate } = videoData;
  const description = desc || "";
  const tags = (tag || []).map((t) => t.tag_name);
  const videoInfo = {
    title,
    description,
    tags,
    pubdate: pubdate ? formatPublishDate(pubdate) : undefined,
    pubdate_timestamp: pubdate,
  };
  if (resolved.kind === "absent") {
    return {
      data_source: "description",
      video_info: {
        ...videoInfo,
        description: description || "该视频没有可用的简介",
        tags: tags.length > 0 ? tags : ["无标签"],
      },
    };
  }
  const { track } = resolved;
  if (track.dataSource === "asr") throw new Error("Unexpected ASR track in subtitle-only read");
  const result: SubtitleData = {
    data_source: track.dataSource,
    video_info: { ...videoInfo, subtitle_text: mergeSubtitleText(track.segments) },
  };
  cacheManager.setVideoInfo(cacheKey, result);
  return result;
}
