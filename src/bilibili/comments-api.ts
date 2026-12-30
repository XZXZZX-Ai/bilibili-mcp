// B站 评论 API
import { extractBVId } from "../utils/bvid.js";
import { credentialManager } from "../utils/credentials.js";
import { CommentsDisabledError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { getBuvid } from "./fingerprint.js";
import type { CommentsResponse } from "./types.js";
import { fetchWithWBI, fetchWithoutWBI } from "./http.js";
import { getVideoInfo } from "./video-api.js";

/**
 * 获取视频评论
 */
export async function getVideoComments(
  videoUrlOrBvid: string,
  page: number = 1,
  pageSize: number = 20,
  sort: number = 1, // 0按时间，1按热度
  includeReplies: boolean = true,
  nextCursor?: number,
) {
  const authHeaders = credentialManager.getAuthHeaders();

  // 解析视频URL、BV号或AV号
  const bvid = extractBVId(videoUrlOrBvid.trim());

  // 获取视频信息，获取aid和cid
  const videoInfo = await getVideoInfo(bvid);
  const oid = videoInfo.aid || videoInfo.cid; // 优先使用aid作为oid

  // 视频评论区固定使用 type=1（Bilibili 评论 API 中 type=2 为旧话题而非番剧）
  const type = "1";

  // 构建标准Referer
  const baseVideoUrl = `https://www.bilibili.com/video/${bvid}/`;

  // /x/v2/reply/(wbi/)main 使用 next 游标翻页（首页 next=0，后续页传上一页返回的 cursor.next）；
  // 同时保留 pn 以兼容现有调用约定。
  const effectiveNext =
    nextCursor !== undefined ? nextCursor : page <= 1 ? 0 : page;

  // 构建评论API参数（fetchWithWBI 会自动添加 wts）
  const params = {
    oid: Number(oid),
    type,
    next: effectiveNext,
    pn: page,
    ps: Math.min(pageSize, 20),
    sort: sort.toString(),
    mode: sort === 0 ? "2" : "3",
  };

  logger.debug(
    "Fetching video comments",
    {
      bvid,
      oid: Number(oid),
      type,
      page,
      next: effectiveNext,
      pageSize,
      sort,
      includeReplies,
    },
    { type: "comments-api" },
  );

  // 获取 buvid 指纹以规避 -352 风控验证，WBI 主路径与普通降级路径均携带
  const buvid = await getBuvid();
  const customHeaders: Record<string, string> = {
    ...authHeaders,
    Referer: baseVideoUrl,
  };
  if (buvid) {
    const existingCookie = customHeaders["Cookie"] || "";
    const buvidCookie = `buvid3=${buvid.buvid3}; buvid4=${buvid.buvid4}`;
    customHeaders["Cookie"] = existingCookie
      ? `${existingCookie}; ${buvidCookie}`
      : buvidCookie;
  }

  // 构建普通评论API参数（无需WBI签名）
  const plainParams = {
    oid: Number(oid),
    type: 1,
    next: effectiveNext,
    pn: page,
    ps: Math.min(pageSize, 20),
    sort,
    mode: sort === 0 ? 2 : 3,
  };

  function fetchCommentsWithFallback() {
    return fetchWithoutWBI("/x/v2/reply/main", plainParams, customHeaders);
  }

  try {
    // 优先尝试带WBI签名的评论API（需要有效的登录Cookie）
    const wbiPath = "/x/v2/reply/wbi/main";
    logger.debug("Trying WBI comments API", { path: wbiPath }, { type: "comments-api" });

    const mainResult = (await fetchWithWBI(
      wbiPath,
      params,
      customHeaders,
    )) as CommentsResponse;

    // 如果WBI接口成功但返回空评论（可能是Cookie过期导致未登录），
    // 则自动降级到无需鉴权的普通接口
    if (
      mainResult &&
      (!mainResult.replies || mainResult.replies.length === 0)
    ) {
      logger.debug(
        "WBI comments API returned empty comments, falling back to plain comments API",
        { bvid, oid: Number(oid) },
        { type: "comments-api" },
      );
      return await fetchCommentsWithFallback();
    }

    return mainResult;
  } catch (error) {
    if (
      error instanceof CommentsDisabledError ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw error;
    }
    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.warn(
      "WBI comments API failed, falling back to plain comments API",
      { error: errorMsg, bvid, oid: Number(oid) },
      { type: "comments-api" },
    );

    // 降级到无需WBI签名的普通评论API（携带 buvid 以规避 -352 风控）
    try {
      return await fetchCommentsWithFallback();
    } catch (fallbackError) {
      const fallbackErrorMsg =
        fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
      logger.error(
        "Plain comments API also failed",
        { error: fallbackErrorMsg, bvid, oid: Number(oid) },
        { type: "comments-api" },
      );
      throw fallbackError;
    }
  }
}
