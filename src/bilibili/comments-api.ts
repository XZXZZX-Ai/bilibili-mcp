// B站 评论 API
import { credentialManager } from "../utils/credentials.js";
import { logger } from "../utils/logger.js";
import { withBuvidHeaders } from "./fingerprint.js";
import { fetchWithWBI, fetchWithoutWBI } from "./http.js";
import { getVideoInfo } from "./video-api.js";
import { runWithUpstreamRisk } from "./upstream-risk.js";

/**
 * 获取视频评论
 */
export async function getVideoComments(
  videoUrlOrBvid: string,
  page: number = 1,
  pageSize: number = 20,
  sort: number = 1, // 0按时间，1按热度
  _includeReplies: boolean = true,
) {
  const authHeaders = credentialManager.getAuthHeaders();

  // 解析视频URL或bvid
  let bvid: string;
  let isBangumi = false;

  if (videoUrlOrBvid.includes("bilibili.com")) {
    // 从URL中提取bvid
    const url = new URL(videoUrlOrBvid);
    const pathParts = url.pathname.split("/").filter(Boolean);

    if (pathParts.includes("bangumi")) {
      isBangumi = true;
    }

    // 提取bvid
    const bvidMatch = videoUrlOrBvid.match(/BV[0-9A-Za-z]{10}/);
    if (!bvidMatch) {
      throw new Error("无法从URL中提取BV号");
    }
    bvid = bvidMatch[0];
  } else {
    // 直接使用bvid
    bvid = videoUrlOrBvid;
  }

  return runWithUpstreamRisk("comments", async (operation) => {
    const videoInfo = await getVideoInfo(bvid);
    const oid = videoInfo.aid || videoInfo.cid;
    const type = isBangumi ? 2 : 1;
    const headers = { ...authHeaders, Referer: `https://www.bilibili.com/video/${bvid}/` };
    const params = {
      oid: Number(oid),
      type,
      pn: page,
      ps: Math.min(pageSize, 20),
      sort,
      mode: sort === 0 ? 2 : 3,
    };

    let mainResult: unknown;
    try {
      mainResult = await fetchWithWBI("/x/v2/reply/wbi/main", {
        ...params,
        type: String(type),
        sort: String(sort),
        mode: String(params.mode),
      }, headers);
      if (!mainResult) return mainResult;
    } catch (error) {
      logger.warn(
        "WBI comments request failed; trying the plain endpoint",
        { error: error instanceof Error ? error.name : "UnknownError" },
        { type: "comments-api" },
      );
    }

    if (mainResult && typeof mainResult === "object" && "replies" in mainResult &&
      Array.isArray(mainResult.replies) && mainResult.replies.length > 0
    ) return mainResult;

    const fallbackHeaders = await withBuvidHeaders(headers, operation);
    return fetchWithoutWBI("/x/v2/reply/main", params, fallbackHeaders);
  });
}
