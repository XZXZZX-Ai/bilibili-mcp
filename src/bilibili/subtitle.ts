// 字幕处理逻辑
import { CREDENTIAL_EXPIRED_RECOVERY_EN } from "../utils/credential-guidance.js";
import { getPlayerData, getVideoSubtitle, getSubtitleContent, checkLoginStatus, matchPartIdentity, resolvePartCid } from "./client.js";
import { biasingCacheIdentity, buildContextualBiasingPrompt } from "../asr/biasing.js";
import type { AsrProgressObserver } from "../asr/progress.js";
import { providerBiasingCapability, providerIdentity, readAsrProvider, type AsrProvider } from "../asr/provider.js";
import { readPreset } from "../asr/selection.js";
import { recognitionPlan } from "../asr/policy.js";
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
  ValidationError,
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
import { assessAiSubtitleIntegrity, extendsBeyondVideoDuration, trustedPartDurationSeconds } from "./subtitle-integrity.js";
import type {
  BilibiliSubtitleItem,
  ChapterInfo,
  SubtitleVerification,
  PartInfo,
  SubtitleBodyItem,
  TranscriptMatch,
  TranscriptSearchOptions,
  VideoTranscriptData,
} from "./types.js";


export interface SubtitleData {
  verification?: SubtitleVerification;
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
const LANGUAGE_PRIORITY = ["zh-Hans", "zh-CN", "zh-Hant", "en"];
const MAX_SUBTITLE_TRACKS = 3;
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
  return /^ai-/i.test(subtitle.lan.trim());
}

function rankSubtitle(track: BilibiliSubtitleItem, preference = "zh-Hans"): number {
  const code = track.lan.trim();
  if (code.toLowerCase() === preference.toLowerCase()) return 0;
  const family = (language: string) => language.replace(/^ai-/i, "").split("-")[0].toLowerCase();
  const lang = family(code);
  const group = lang === family(preference) ? 1 : lang === "zh" ? 2 : lang === "en" ? 3 : 4;
  const priority = LANGUAGE_PRIORITY.indexOf(code);
  return group * 20 + (isAiSubtitle(track) ? 10 : 0) + (priority < 0 ? LANGUAGE_PRIORITY.length : priority);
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

function assertCueCount(body: SubtitleBodyItem[]): void {
  if (body.length > MAX_SUBTITLE_BODY_ITEMS) {
    throw new Error("Subtitle body item count exceeds maximum limit");
  }
}

/**
 * 合并字幕内容为文本
 */
function mergeSubtitleText(
  body: SubtitleBodyItem[],
  includeTimestamps?: boolean,
): string {
  assertCueCount(body);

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
  assertCueCount(body);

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

async function readPartChaptersSafe(
  scope: CredentialScope,
  bvid: string,
  cid: number,
  signal: AbortSignal | undefined,
): Promise<readonly ChapterInfo[]> {
  const cached = sessionTranscriptCache.getChapters(scope, bvid, cid);
  if (cached !== undefined) return cached;
  try {
    if (typeof getPlayerData !== "function") return [];
    throwIfAborted(signal);
    const playerData = await runWithOperationSignal(signal, () => getPlayerData(bvid, cid));
    throwIfAborted(signal);
    ensureCredentialScope(scope);
    const viewPoints = playerData?.view_points;
    const chapters: ChapterInfo[] = Array.isArray(viewPoints)
      ? viewPoints.map((vp) => ({
          title: boundedRemoteText(vp.content || vp.title, 500),
          start_seconds: vp.from,
          end_seconds: vp.to,
        }))
      : [];
    sessionTranscriptCache.setChapters(scope, bvid, cid, chapters);
    return chapters;
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return [];
  }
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
  const { subtitle: { subtitles } } = await getVideoSubtitle(bvid, cid);
  const verification: SubtitleVerification = {
    status: "missing", tracks_checked: 0, rejected: [], checks: [], limitations: ["audio_not_checked"],
  };
  if (subtitles.length === 0) {
    await verifyLoginForEmptySubtitles(bvid);
    verification.checks.push("signed_in");
    return { kind: "absent", reason: "No subtitles available", verification };
  }

  const candidates = subtitles.filter(track => !excludeAiSubtitles || !isAiSubtitle(track))
    .sort((a, b) => rankSubtitle(a, preferredLang) - rankSubtitle(b, preferredLang));
  if (candidates.length === 0) {
    verification.limitations.push("ai_excluded");
    return { kind: "absent", reason: "Only excluded AI subtitles available", verification };
  }

  const duration = trustedPartDurationSeconds(cid, pages, videoData);
  const seen = new Set<string>();
  for (const track of candidates) {
    if (seen.has(track.subtitle_url)) continue;
    if (verification.tracks_checked >= MAX_SUBTITLE_TRACKS) {
      verification.limitations.push("tracks_capped");
      break;
    }
    seen.add(track.subtitle_url);
    verification.tracks_checked++;
    const { body } = await getSubtitleContent(track.subtitle_url);
    assertCueCount(body);
    if (!body.some(row => row.content.trim())) {
      verification.rejected.push("empty");
      continue;
    }
    const ai = isAiSubtitle(track);
    const language = track.lan.trim();
    if (ai) {
      const second = await getSubtitleContent(track.subtitle_url);
      assertCueCount(second.body);
      const verdict = assessAiSubtitleIntegrity(body, second.body, language.toLowerCase(), duration);
      if (!verdict.usable) {
        verification.rejected.push(verdict.reason);
        continue;
      }
      verification.checks.push("stable");
      if (verdict.scriptChecked) verification.checks.push("zh_script");
      else if (language.toLowerCase() === "ai-zh") verification.limitations.push("too_few_letters");
    } else if (extendsBeyondVideoDuration(body, duration)) {
      verification.rejected.push("overlong");
      continue;
    }
    verification.checks.push("nonempty");
    if (duration === undefined) verification.limitations.push("duration_unknown");
    else {
      verification.checks.push("duration");
      if (duration >= 60 && body.reduce((sum, row) => sum + row.to - row.from, 0) < duration / 10) {
        verification.limitations.push("sparse_cues");
      }
    }
    verification.status = verification.limitations.length > 1 ? "uncertain" : "usable";
    return {
      kind: "track",
      track: { segments: body, dataSource: ai ? "ai_subtitle" : "subtitle", language, verification },
    };
  }
  verification.status = "unusable";
  return { kind: "absent", reason: "No usable subtitle content", verification };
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
  const preset = readPreset();
  const plan = recognitionPlan(preset, fallbackToAsr, forceAsr);
  const automatic = preset === "smart" && plan === "smart" ? "smart" : undefined;
  const scope = credentialManager.getCredentialScope();
  const part = await readPart(scope, bvid, bvidOrUrl, page, signal);
  ensureCredentialScope(scope);
  const { cid, pages, videoData } = part;
  const title = boundedRemoteText(videoData.title, 512);
  const description = boundedRemoteText(videoData.desc, 20_000);
  const resolvedPage = page ?? matchPartIdentity(videoData.cid, pages, videoData.title).page;
  const partTitle = matchPartIdentity(cid, pages, videoData.title).title;
  const sourceUrl = buildTranscriptSourceUrl(bvid, pages, resolvedPage);

  const requireSpeechTiming = () => {
    if (wantsTimedOutput || wantsSearch) throw new AsrError("ASR_TIMING_UNSUPPORTED", "Speech timing required.");
  };
  const buildSegmentResult = (
    { segments: body, dataSource, language, asr, text, verification }: TranscriptTrack,
  ): VideoTranscriptData => {
    if (asr?.timing === "untimed") requireSpeechTiming();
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
        ...(verification && { verification }),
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
      ...(verification && { verification }),
      language,
      transcript: text ?? mergeSubtitleText(filteredBody, includeTimestamps),
      title,
      source_url: sourceUrl,
      page: resolvedPage,
    };
  };

  let verification: SubtitleVerification | undefined;
  const buildDescriptionFallback = (reason: string): VideoTranscriptData => {
    if (!fallbackToDescription || wantsSearch || wantsTimedOutput) {
      const suffix = wantsSearch
        ? "; description fallback is incompatible with keyword search"
        : wantsTimedOutput
          ? "; description fallback is incompatible with timestamps or range"
          : "";
      throw new NoSubtitleError(`${reason}${suffix}`, verification);
    }
    return {
      bvid,
      data_source: "description",
      transcript: description,
      ...(verification && { verification }),
      title,
      source_url: sourceUrl,
      page: resolvedPage,
    };
  };

  const key = subtitleKey(scope, bvid, cid, preferredLang, excludeAiSubtitles);
  const recognitionKey = (identity: string, biasingId: string) =>
    JSON.stringify([key, "asr", identity, biasingId]);
  const durationSeconds = trustedPartDurationSeconds(cid, pages, videoData);
  const range = durationSeconds !== undefined && (startSeconds !== undefined || endSeconds !== undefined)
    ? { start_seconds: startSeconds ?? 0, end_seconds: Math.min(endSeconds ?? durationSeconds, durationSeconds) }
    : undefined;
  const computeBiasing = (provider: AsrProvider, chapters: readonly ChapterInfo[] | undefined) => {
    const capability = providerBiasingCapability(provider);
    const prompt = capability === "none"
      ? undefined
      : buildContextualBiasingPrompt({
          videoTitle: title,
          partTitle,
          chapters,
          range,
        });
    return {
      prompt,
      id: biasingCacheIdentity(capability, prompt),
    };
  };
  const pastEnd = range && range.start_seconds > range.end_seconds;
  let reason = "ASR was explicitly requested with force_asr: true";
  if (plan !== "force") {
    if (plan === "fallback" && preset === "on-demand" && !pastEnd) {
      const earlyProvider = readAsrProvider();
      const earlyBiasing = computeBiasing(
        earlyProvider,
        sessionTranscriptCache.getChapters(scope, bvid, cid),
      );
      const cached = sessionTranscriptCache.get(key)
        ?? sessionTranscriptCache.get(
          recognitionKey(providerIdentity(earlyProvider), earlyBiasing.id),
          range,
        );
      if (cached && (!(wantsTimedOutput || wantsSearch) ||
          cached.dataSource !== "asr" || cached.asr?.timing === "speech_segment")) return buildSegmentResult(cached);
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
    verification = resolved.verification;
    if (plan === "on-demand") return buildDescriptionFallback(reason);
  }

  if (automatic && readPreset() !== automatic) throw createAbortError();
  if (pastEnd) throw new ValidationError("start_seconds exceeds the selected Part duration.");
  const provider = readAsrProvider();
  const chapters = providerBiasingCapability(provider) !== "none" || automatic !== undefined
    ? await readPartChaptersSafe(scope, bvid, cid, signal)
    : undefined;
  ensureCredentialScope(scope);
  const biasing = computeBiasing(provider, chapters);
  const asrKey = recognitionKey(providerIdentity(provider), biasing.id);
  const cached = sessionTranscriptCache.get(asrKey, range);
  if (cached) return buildSegmentResult(cached);
  if (provider.kind === "service" && provider.format === "json") {
    requireSpeechTiming();
  }
  const resolved = await sessionTranscriptCache.resolve(
    asrKey, scope, bvid, part,
    async (sharedSignal, report, rekey) => {
      if (durationSeconds === undefined) {
        throw new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          "The selected Part has no trustworthy duration metadata.",
        );
      }
      const asr = await transcribeVideoPart(
        {
          bvid,
          cid,
          durationSeconds,
          ...(range && { range }),
          ...(biasing.prompt && { biasingPrompt: biasing.prompt }),
          ...(chapters && chapters.length > 0 && { chapters }),
        },
        {
          provider,
          automatic,
          onMigrated: (identity) => rekey(recognitionKey(identity, biasing.id)),
        },
        sharedSignal, report,
      );
      if (!asr) {
        return { kind: "absent", reason: "Bilibili returned no valid audio-only representation" };
      }
      const segments = range ? filterSegmentsByRange(asr.segments, range.start_seconds, range.end_seconds) : asr.segments;
      return { kind: "track", track: { ...asr, segments, dataSource: "asr" } };
    },
    signal,
    onProgress,
    { automatic, range },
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
      verification: resolved.verification,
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
    verification: track.verification,
    video_info: { ...videoInfo, subtitle_text: mergeSubtitleText(track.segments) },
  };
  cacheManager.setVideoInfo(cacheKey, result);
  return result;
}
