// B站 buvid 指纹模块
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { throttledFetch, type HttpOperationContext } from "./http.js";
import { SECURITY_LIMITS } from "../security/limits.js";
import { parseBoundedJsonResponse } from "../utils/bounded-response.js";
import {
  getOperationSignal,
  runWithOperationSignal,
  throwIfAborted,
  waitForSharedOperation,
} from "../security/operation-context.js";
import { ResourceLimitError, TimeoutError } from "../utils/errors.js";

const BASE_URL = config.baseUrl;

let cachedBuvid: {
  buvid3: string;
  buvid4: string;
  expireTime: number;
} | null = null;
let inFlightBuvid: Promise<{ buvid3: string; buvid4: string } | null> | null =
  null;
let activeBuvidWaiters = 0;
let cacheRevision = 0;

export function clearBuvidCache(): void {
  cacheRevision += 1;
  cachedBuvid = null;
  inFlightBuvid = null;
}

async function fetchAndCacheBuvid(revision: number): Promise<{
  buvid3: string;
  buvid4: string;
} | null> {
  try {
    return await throttledFetch(async (controller) => {
      const resp = await fetch(`${BASE_URL}/x/frontend/finger/spi`, {
        headers: {
          "User-Agent": config.userAgent,
          Referer: config.referer,
        },
        redirect: "manual",
        signal: controller.signal,
      });

      if (!resp.ok) return null;

      const data = await parseBoundedJsonResponse<{
        code?: unknown;
        data?: { b_3?: unknown; b_4?: unknown };
      }>(resp, SECURITY_LIMITS.fingerprintBytes, "bilibili_fingerprint_json");
      const buvid3 = data.data?.b_3;
      const buvid4 = data.data?.b_4;
      if (
        data.code !== 0 ||
        typeof buvid3 !== "string" ||
        typeof buvid4 !== "string" ||
        buvid3.length < 1 ||
        buvid4.length < 1 ||
        buvid3.length > 256 ||
        buvid4.length > 256 ||
        !/^[A-Za-z0-9._~-]+$/.test(buvid3) ||
        !/^[A-Za-z0-9._~-]+$/.test(buvid4)
      ) {
        return null;
      }

      if (revision === cacheRevision) {
        cachedBuvid = { buvid3, buvid4, expireTime: Date.now() + 24 * 60 * 60 * 1000 };
      }
      return { buvid3, buvid4 };
    });
  } catch (error) {
    logger.warn(
      "Failed to fetch buvid fingerprint, continuing without it",
      { error: error instanceof Error ? error.name : "UnknownError" },
    );
    return null;
  }
}

/**
 * 获取 buvid 指纹 Cookie（规避 Bilibili 反爬 -352 错误）
 * buvid3/buvid4 是 Bilibili 用来识别浏览器的指纹 Cookie，
 * 无需登录即可从 /x/frontend/finger/spi 接口获取
 */
export async function getBuvid(operation?: HttpOperationContext): Promise<{
  buvid3: string;
  buvid4: string;
} | null> {
  const signal = getOperationSignal(operation?.signal);
  throwIfAborted(signal);
  const now = Date.now();
  if (operation && operation.deadlineAt <= now) {
    throw new TimeoutError("Fingerprint request deadline exceeded", config.requestTimeoutMs);
  }

  if (cachedBuvid && cachedBuvid.expireTime > now) {
    return { buvid3: cachedBuvid.buvid3, buvid4: cachedBuvid.buvid4 };
  }

  if (!inFlightBuvid) {
    const revision = cacheRevision;
    const pending = runWithOperationSignal(undefined, () => fetchAndCacheBuvid(revision));
    inFlightBuvid = pending.finally(() => {
      if (revision === cacheRevision) inFlightBuvid = null;
    });
  }

  if (activeBuvidWaiters >= SECURITY_LIMITS.bootstrapWaiters) {
    throw new ResourceLimitError(
      "Fingerprint waiter capacity is full",
      "fingerprint_waiters",
      SECURITY_LIMITS.bootstrapWaiters,
    );
  }
  activeBuvidWaiters += 1;
  try {
    return await waitForSharedOperation(
      inFlightBuvid,
      signal,
      operation?.deadlineAt,
      () => new TimeoutError("Fingerprint request deadline exceeded", config.requestTimeoutMs),
    );
  } finally {
    activeBuvidWaiters -= 1;
  }
}


export async function withBuvidHeaders(
  headers: Record<string, string>,
  operation?: HttpOperationContext,
): Promise<Record<string, string>> {
  const buvid = await getBuvid(operation);
  const { Cookie, ...rest } = headers;
  const cookies = (Cookie ?? "").split(";").map((value) => value.trim())
    .filter((value) => value && !/^buvid[34]=/i.test(value));
  if (buvid) cookies.push(`buvid3=${buvid.buvid3}`, `buvid4=${buvid.buvid4}`);
  return cookies.length > 0 ? { ...rest, Cookie: cookies.join("; ") } : rest;
}
