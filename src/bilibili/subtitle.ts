// 字幕处理逻辑
import { getVideoSubtitle, getSubtitleContent, checkLoginStatus, matchPartIdentity, resolvePartCid } from "./client.js";
import { transcribeVideoPart } from "../asr/transcription.js";
import { extractBVId } from "../utils/bvid.js";
import { cacheManager } from "../utils/cache.js";
import {
  AsrError,
  BilibiliAPIError,
  NoSubtitleError,
  PaidVideoError,
  ResourceLimitError,
} from "../utils/errors.js";
import { logger, redactSecrets } from "../utils/logger.js";
import { SECURITY_LIMITS, utf8ByteLength } from "../security/limits.js";
import { throwIfAborted } from "../security/operation-context.js";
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
 * 字幕语言优先级（人工中文字幕优先于 AI 自动生成中文字幕）
 */
const LANGUAGE_PRIORITY = ["zh-Hans", "zh-CN", "zh-Hant", "ai-zh", "en"];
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
      `Video ${bvid} returned an empty subtitle list and current Bilibili credentials are not logged in. Run "npx -y @xzxzzx/bilibili-mcp@latest config", then "npx -y @xzxzzx/bilibili-mcp@latest check", or update environment variables.`,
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
): BilibiliSubtitleItem | null {
  if (!subtitles || subtitles.length === 0) {
    return null;
  }

  // 如果用户指定了偏好语言，按 精确匹配 > 人工地区变体 > AI 对应语种 > lan_doc 匹配
  if (preferredLang) {
    const exactPreferred = subtitles.find((s) => s.lan === preferredLang);
    if (exactPreferred) {
      return exactPreferred;
    }
    if (!preferredLang.startsWith("ai-")) {
      const regionalPreferred = subtitles.find(
        (s) => !isAiSubtitle(s) && s.lan.startsWith(`${preferredLang}-`),
      );
      if (regionalPreferred) {
        return regionalPreferred;
      }
      const aiPrefix = `ai-${preferredLang}`;
      const aiPreferred = subtitles.find(
        (s) => s.lan === aiPrefix || s.lan.startsWith(`${aiPrefix}-`),
      );
      if (aiPreferred) {
        return aiPreferred;
      }
    }
    const docPreferred = subtitles.find((s) => s.lan_doc.includes(preferredLang));
    if (docPreferred) {
      return docPreferred;
    }
  }

  // 按优先级选择：同一语言优先精确匹配 > 人工地区变体 > 包含匹配（如人工 en / en-US 优先于 ai-en）
  for (const lang of LANGUAGE_PRIORITY) {
    const exactSubtitle = subtitles.find((s) => s.lan === lang);
    if (exactSubtitle) {
      return exactSubtitle;
    }
    if (!lang.startsWith("ai-")) {
      const regionalSubtitle = subtitles.find(
        (s) => !isAiSubtitle(s) && s.lan.startsWith(`${lang}-`),
      );
      if (regionalSubtitle) {
        return regionalSubtitle;
      }
    }
    const partialSubtitle = subtitles.find((s) => s.lan.includes(lang));
    if (partialSubtitle) {
      return partialSubtitle;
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

/**
 * 获取纯视频转录文本
 *
 * 不自动降级到描述。如果字幕不可用：
 * - fallbackToDescription=false -> throw NoSubtitleError
 * - fallbackToDescription=true -> return description text
 * - COOKIE_EXPIRED 错误始终向上传播
 * - 当 timestamps 或 range 被请求时，拒绝 description fallback
 * - searchOptions 存在时拒绝 description fallback，只搜索真实字幕
 */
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
  signal?: AbortSignal,
): Promise<VideoTranscriptData> {
  throwIfAborted(signal);
  const bvid = extractBVId(bvidOrUrl);
  const wantsTimedOutput = includeTimestamps || startSeconds !== undefined || endSeconds !== undefined;
  const wantsSearch = searchOptions !== undefined;
  const { cid, pages, videoData } = await resolvePartCid(bvidOrUrl, page);
  const title = boundedRemoteText(videoData.title, 512);
  const description = boundedRemoteText(videoData.desc, 20_000);
  const resolvedPage = page ?? matchPartIdentity(videoData.cid, pages, videoData.title).page;
  const sourceUrl = buildTranscriptSourceUrl(bvid, pages, resolvedPage);

  const buildSegmentResult = (
    body: SubtitleBodyItem[],
    dataSource: "subtitle" | "ai_subtitle" | "asr",
    language?: string,
  ): VideoTranscriptData => {
    const filteredBody = filterSegmentsByRange(body, startSeconds, endSeconds);

    if (wantsSearch) {
      const { query, max_matches, context_segments } = searchOptions!;
      const buildSearchResult = (
        transcript: string,
        matches: TranscriptMatch[],
        totalMatches: number,
      ): VideoTranscriptData => ({
        bvid,
        data_source: dataSource,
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
      language,
      transcript: mergeSubtitleText(filteredBody, includeTimestamps),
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

  const handleDefinitiveSubtitleAbsence = async (
    reason: string,
    runAsr = fallbackToAsr,
  ): Promise<VideoTranscriptData> => {
    if (runAsr) {
      throwIfAborted(signal);
      const durationSeconds = trustedPartDurationSeconds(cid, pages, videoData);
      if (
        durationSeconds === undefined ||
        !Number.isFinite(durationSeconds) ||
        durationSeconds <= 0
      ) {
        throw new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          "The selected Part has no trustworthy duration metadata.",
        );
      }
      const asrRequest = {
        bvid,
        cid,
        durationSeconds,
      };
      const asr = signal === undefined
        ? await transcribeVideoPart(asrRequest)
        : await transcribeVideoPart(asrRequest, {}, signal);
      if (asr !== null) {
        return buildSegmentResult(asr.segments, "asr", asr.language);
      }
      return buildDescriptionFallback(
        `${reason}; Bilibili returned no valid audio-only representation`,
      );
    }
    return buildDescriptionFallback(reason);
  };

  // force_asr 显式授权运行本地 ASR：绕过字幕元数据与内容选择
  if (forceAsr) {
    return await handleDefinitiveSubtitleAbsence(
      "ASR was explicitly requested with force_asr: true",
      true,
    );
  }

  // 获取字幕列表
  try {
    const subtitleData = await getVideoSubtitle(bvid, cid);

    if (
      !subtitleData?.subtitle?.subtitles ||
      subtitleData.subtitle.subtitles.length === 0
    ) {
      await verifyLoginForEmptySubtitles(bvid);
      return await handleDefinitiveSubtitleAbsence(
        `Video ${bvid} has no subtitles available`,
      );
    }

    let availableSubtitles = subtitleData.subtitle.subtitles;
    if (excludeAiSubtitles) {
      const humanSubtitles = availableSubtitles.filter((s) => !isAiSubtitle(s));
      if (humanSubtitles.length === 0) {
        return await handleDefinitiveSubtitleAbsence(
          `Video ${bvid} has only AI subtitles and exclude_ai_subtitles is enabled`,
        );
      }
      availableSubtitles = humanSubtitles;
    }

    const bestSubtitle = selectBestSubtitle(
      availableSubtitles,
      preferredLang,
    );

    if (!bestSubtitle) {
      return await handleDefinitiveSubtitleAbsence(
        `No suitable subtitle found for video ${bvid}`,
      );
    }

    const subtitleContent = await getSubtitleContent(
      bestSubtitle.subtitle_url,
    );

    if (!subtitleContent?.body || subtitleContent.body.length === 0) {
      return await handleDefinitiveSubtitleAbsence(
        `Subtitle body is empty for video ${bvid}`,
      );
    }

    // 对每个选中的 ai-* 无条件做确定性完整性评估（稳定性 → 时长 → 语言，语言仅针对 ai-zh）；
    // 不通过则绝不返回正文，进入既有确定性缺失路径（ASR/description/错误）；
    // 同语言语义偏差为接受限制（force_asr/exclude_ai_subtitles 控制）；人工字幕保持单读路径
    if (isAiSubtitle(bestSubtitle)) {
      const secondContent = await getSubtitleContent(bestSubtitle.subtitle_url);
      const assessment = assessAiSubtitleIntegrity(
        subtitleContent?.body ?? [],
        secondContent?.body ?? [],
        bestSubtitle.lan,
        trustedPartDurationSeconds(cid, pages, videoData),
      );
      if (!assessment.usable) {
        return await handleDefinitiveSubtitleAbsence(
          `AI subtitle ${bvid} ${assessment.reason}`,
        );
      }
    }

    return buildSegmentResult(
      subtitleContent.body,
      isAiSubtitle(bestSubtitle) ? "ai_subtitle" : "subtitle",
      bestSubtitle.lan,
    );
  } catch (error) {
    // COOKIE_EXPIRED must propagate
    if (
      error instanceof BilibiliAPIError &&
      error.code === "COOKIE_EXPIRED"
    ) {
      throw error;
    }
    if (error instanceof AsrError || fallbackToAsr) {
      throw error;
    }
    // NoSubtitleError: only rethrow if fallback disabled
    if (error instanceof NoSubtitleError) {
      if (!fallbackToDescription || wantsSearch) throw error;
      if (wantsTimedOutput) throw error;
      return {
        bvid,
        data_source: "description",
        transcript: description,
        title,
        source_url: sourceUrl,
        page: resolvedPage,
      };
    }
    throw error;
  }
}

/**
 * 获取视频信息及字幕
 */
export async function getVideoInfoWithSubtitle(
  bvidOrUrl: string,
  preferredLang?: string,
  page?: number,
  excludeAiSubtitles?: boolean,
): Promise<SubtitleData> {
  try {
    const bvid = extractBVId(bvidOrUrl);

    // 生成缓存键（包含 page 与 exclude 选项）— 在 resolvePartCid 之前检查以避免网络请求
    const cacheKey = cacheManager.generateKey('video', bvid, preferredLang, page, excludeAiSubtitles ?? false);
    const cachedData = cacheManager.getVideoInfo(cacheKey) as SubtitleData | undefined;
    if (cachedData) {
      logger.debug("Video cache hit", { bvid, cacheKey }, { type: "subtitle" });
      return cachedData;
    }

    logger.debug("Video cache miss", { bvid, cacheKey }, { type: "subtitle" });

    const { cid, pages, videoData } = await resolvePartCid(bvidOrUrl, page);

    const title = videoData.title;
    const description = videoData.desc || "";
    const tags = (videoData.tag || []).map((t) => t.tag_name);
    const pubdate = videoData.pubdate;
    const formattedDate = pubdate ? formatPublishDate(pubdate) : undefined;

    // 简介降级结果（无字幕/被过滤/不可用统一路径）
    const descriptionFallback = (): SubtitleData => ({
      data_source: "description",
      video_info: {
        title,
        description: description || "该视频没有可用的简介",
        tags: tags.length > 0 ? tags : ["无标签"],
        pubdate: formattedDate,
        pubdate_timestamp: pubdate,
      },
    });

    // 尝试获取字幕
    try {
      const subtitleData = await getVideoSubtitle(bvid, cid);

      if (!subtitleData?.subtitle?.subtitles || subtitleData.subtitle.subtitles.length === 0) {
        await verifyLoginForEmptySubtitles(bvid);

        // 已登录但视频本身无字幕，使用简介降级
        logger.info(
          "Video has no subtitles while credentials are logged in",
          { bvid },
          { type: "subtitle" },
        );

        const result = descriptionFallback();
        // 不缓存无字幕结果，以便下次重试时能拉取最新生成的字幕
        logger.debug(
          "Not caching fallback result to allow future retries",
          { bvid },
          { type: "subtitle" },
        );
        return result;
      }

      // 选择最佳字幕
      const availableSubtitles = excludeAiSubtitles
        ? subtitleData.subtitle.subtitles.filter((s) => !isAiSubtitle(s))
        : subtitleData.subtitle.subtitles;

      if (availableSubtitles.length === 0) {
        const result = descriptionFallback();
        // 不缓存无字幕结果，以便下次重试时能拉取最新生成的字幕
        logger.debug(
          "Not caching exclude-filtered fallback result to allow future retries",
          { bvid },
          { type: "subtitle" },
        );
        return result;
      }

      const bestSubtitle = selectBestSubtitle(availableSubtitles, preferredLang);

      if (!bestSubtitle) {
        const result = descriptionFallback();
        // 不缓存无字幕结果，以便下次重试时能拉取最新生成的字幕
        logger.debug(
          "Not caching fallback result to allow future retries",
          { bvid },
          { type: "subtitle" },
        );
        return result;
      }

      // 获取字幕内容
      const subtitleContent = await getSubtitleContent(bestSubtitle.subtitle_url);

      if (!subtitleContent?.body || subtitleContent.body.length === 0) {
        const result = descriptionFallback();
        // 不缓存无字幕结果，以便下次重试时能拉取最新生成的字幕
        logger.debug(
          "Not caching fallback result to allow future retries",
          { bvid },
          { type: "subtitle" },
        );
        return result;
      }

      // 对选中的 ai-* 无条件做确定性完整性评估（稳定性 → 时长 → 语言，语言仅针对 ai-zh）；不通过则返回 description 且不缓存
      if (isAiSubtitle(bestSubtitle)) {
        const secondContent = await getSubtitleContent(bestSubtitle.subtitle_url);
        const assessment = assessAiSubtitleIntegrity(
          subtitleContent.body,
          secondContent?.body ?? [],
          bestSubtitle.lan,
          trustedPartDurationSeconds(cid, pages, videoData),
        );
        if (!assessment.usable) {
          const result = descriptionFallback();
          // 不缓存不可用结果，以便下次重试时能拉取最新生成的字幕
          logger.debug(
            "Not caching unusable ai-* fallback result to allow future retries",
            { bvid },
            { type: "subtitle" },
          );
          return result;
        }
      }

      // 合并字幕文本
      const subtitleText = mergeSubtitleText(subtitleContent.body);

      const result: SubtitleData = {
        data_source: isAiSubtitle(bestSubtitle) ? "ai_subtitle" : "subtitle",
        video_info: {
          title,
          description,
          tags,
          subtitle_text: subtitleText,
          pubdate: formattedDate,
          pubdate_timestamp: pubdate,
        },
      };
      // 存入缓存
      cacheManager.setVideoInfo(cacheKey, result);
      return result;
    } catch (error) {
      // COOKIE_EXPIRED 错误必须向上传播，不能静默降级
      if (error instanceof BilibiliAPIError && error.code === 'COOKIE_EXPIRED') {
        throw error;
      }
      // Transport/API/parser failures must remain errors. Only the explicit
      // verified-empty branches above may return description data.
      logger.warn(
        "Failed to fetch subtitles",
        { bvid, error: error instanceof Error ? error.name : "UnknownError" },
        { type: "subtitle" },
      );
      throw error;
    }
  } catch (error) {
    logger.error(
      "Error getting video info with subtitle",
      { error: redactSecrets(error) },
      { type: "subtitle" },
    );
    throw error;
  }
}
