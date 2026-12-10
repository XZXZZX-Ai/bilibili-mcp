// B站 API HTTP 层：限流、重试、WBI 签名请求、普通请求
import { CREDENTIAL_EXPIRED_EN, CREDENTIAL_EXPIRED_RECOVERY_EN } from "../utils/credential-guidance.js";
import { config } from "../config.js";
import {
  BilibiliAPIError,
  CommentsDisabledError,
  NetworkError,
  PaidVideoError,
  ResourceLimitError,
  TimeoutError,
  UpstreamResponseError,
  UpstreamRiskControlError,
  type UpstreamEndpointFamily,
  ValidationError,
} from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { withRetry } from "../utils/retry.js";
import { credentialManager, isCookieValue, type BilibiliCredentials } from "../utils/credentials.js";
import { clearWbiCache, generateWBISign, getWBI } from "./wbi.js";
import { clearBuvidCache, withBuvidHeaders } from "./fingerprint.js";
import { endpointFamily, runWithUpstreamRisk } from "./upstream-risk.js";
import { SECURITY_LIMITS } from "../security/limits.js";
import {
  abortableDelay,
  createAbortError,
  getOperationSignal,
  linkAbortSignal,
  throwIfAborted,
} from "../security/operation-context.js";
import { parseBoundedJsonResponse } from "../utils/bounded-response.js";

const BASE_URL = config.baseUrl;

// 请求限流 - 避免高频请求被 Bilibili 限制
const RATE_LIMIT_MS = config.rateLimitMs;
const REQUEST_TIMEOUT_MS = config.requestTimeoutMs;
const PAID_VIDEO_ENDPOINTS = new Set([
  "/x/web-interface/view",
  "/x/web-interface/wbi/view",
  "/x/player/v2",
]);
let lastRequestTime: number | null = null;
let pendingAdmissions = 0;
let activeAndQueuedOperations = 0;

export interface HttpOperationContext {
  signal?: AbortSignal;
  deadlineAt: number;
}

function isExplicitPaidVideoDenial(path: string, message: unknown): boolean {
  return (
    PAID_VIDEO_ENDPOINTS.has(path) &&
    typeof message === "string" &&
    /(?:付费|购买后|需购买)/u.test(message)
  );
}

async function reserveAdmission(
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (pendingAdmissions >= SECURITY_LIMITS.httpAdmissionQueue) {
    throw new ResourceLimitError(
      "Bilibili request admission queue is full",
      "http_admission_queue",
      SECURITY_LIMITS.httpAdmissionQueue,
    );
  }

  const now = Date.now();
  const scheduledAt =
    lastRequestTime === null
      ? now
      : Math.max(now, lastRequestTime + RATE_LIMIT_MS);
  const waitMs = scheduledAt - now;
  const maxWaitMs = Math.min(
    Math.max(0, deadlineAt - now),
    SECURITY_LIMITS.httpAdmissionWaitMs,
  );

  if (waitMs > maxWaitMs) {
    throw new ResourceLimitError(
      "Bilibili request admission deadline exceeded",
      "http_admission_wait_ms",
      maxWaitMs,
    );
  }

  lastRequestTime = scheduledAt;
  pendingAdmissions += 1;
  try {
    if (waitMs > 0) {
      await abortableDelay(waitMs, signal);
    }
    throwIfAborted(signal);
    if (Date.now() >= deadlineAt) {
      throw new TimeoutError(
        `Request timeout: ${REQUEST_TIMEOUT_MS}ms`,
        REQUEST_TIMEOUT_MS,
      );
    }
  } finally {
    pendingAdmissions -= 1;
  }
}

/**
 * 带限流和超时控制的请求包装器
 */
export async function throttledFetch<T>(
  fetchFn: (controller: AbortController) => Promise<T>,
  options: {
    signal?: AbortSignal;
    deadlineAt?: number;
  } = {},
): Promise<T> {
  const signal = getOperationSignal(options.signal);
  throwIfAborted(signal);
  if (
    activeAndQueuedOperations >= SECURITY_LIMITS.httpConcurrentOperations
  ) {
    throw new ResourceLimitError(
      "Bilibili request capacity is full",
      "http_operation_capacity",
      SECURITY_LIMITS.httpConcurrentOperations,
    );
  }
  activeAndQueuedOperations += 1;
  const deadlineAt = options.deadlineAt ??
    (Date.now() + REQUEST_TIMEOUT_MS);

  let controller: AbortController | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let unlinkAbort = () => {};
  let timedOut = false;

  try {
    await reserveAdmission(deadlineAt, signal);
    throwIfAborted(signal);
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new TimeoutError(
        `Request timeout: ${REQUEST_TIMEOUT_MS}ms`,
        REQUEST_TIMEOUT_MS,
      );
    }

    // 创建 AbortController 用于总操作截止时间控制
    controller = new AbortController();
    unlinkAbort = linkAbortSignal(signal, controller);
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller?.abort();
      logger.error(
        `Request timeout after ${REQUEST_TIMEOUT_MS}ms`,
        {},
        { type: "request-timeout" },
      );
    }, remainingMs);
    return await fetchFn(controller);
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (
      timedOut &&
      error instanceof Error &&
      error.name === "AbortError"
    ) {
      throw new TimeoutError(
        `Request timeout: ${REQUEST_TIMEOUT_MS}ms`,
        REQUEST_TIMEOUT_MS,
      );
    }
    if (error instanceof TypeError) {
      throw new NetworkError("Network request failed", error);
    }
    throw error;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    unlinkAbort();
    controller?.abort(); // 确保 AbortController 被清理
    activeAndQueuedOperations -= 1;
  }
}

/**
 * 带重试机制的请求包装器
 */
export async function retryableFetch<T>(
  fetchFn: (context: HttpOperationContext) => Promise<T>,
  signal?: AbortSignal,
  deadlineAt = Date.now() + REQUEST_TIMEOUT_MS,
): Promise<T> {
  const operationSignal = getOperationSignal(signal);
  return withRetry(
    () => fetchFn({ signal: operationSignal, deadlineAt }),
    {
    maxRetries: 3,
    baseDelay: 1000,
    maxDelay: 10000,
    retryableStatusCodes: [408, 429, 500, 502, 503, 504],
    retryableErrorTypes: ["NetworkError", "TimeoutError"],
    signal: operationSignal,
    deadlineAt,
    },
  );
}

/**
 * 检查当前 Cookie 是否处于登录状态。
 * 该函数不会在日志或错误信息中输出任何 Cookie 内容。
 */
export async function checkLoginStatus(
  candidate?: BilibiliCredentials,
  signal?: AbortSignal,
): Promise<{ isLogin: boolean }> {
  const operationSignal = getOperationSignal(signal);
  throwIfAborted(operationSignal);
  if (candidate !== undefined) {
    if (
      !candidate ||
      !isCookieValue(candidate.sessdata) ||
      !isCookieValue(candidate.bili_jct) ||
      typeof candidate.dedeuserid !== "string" || !/^[1-9]\d*$/.test(candidate.dedeuserid) ||
      !Number.isFinite(candidate.expiresAt) || candidate.expiresAt <= Date.now()
    ) {
      throw new ValidationError("Invalid candidate Bilibili credentials");
    }
  }
  const authHeaders = credentialManager.getAuthHeaders(candidate);
  const data = await fetchWithoutWBI("/x/web-interface/nav", undefined, authHeaders, operationSignal);
  throwIfAborted(operationSignal);
  if (
    !data || typeof data !== "object" || Array.isArray(data) ||
    !("isLogin" in data) || typeof data.isLogin !== "boolean"
  ) {
    throw new UpstreamResponseError("Invalid Bilibili login response");
  }
  if (candidate && data.isLogin) {
    const mid = "mid" in data ? data.mid : undefined;
    if (
      !((typeof mid === "number" && Number.isSafeInteger(mid) && mid > 0) ||
        (typeof mid === "string" && /^[1-9]\d*$/.test(mid))) ||
      String(mid) !== candidate.dedeuserid
    ) {
      throw new UpstreamResponseError("Bilibili login account does not match candidate");
    }
  }
  return { isLogin: data.isLogin };
}

async function readApiResponse(
  response: Response,
  path: string,
  family: UpstreamEndpointFamily | undefined,
  maxResponseBytes: number,
  signed: boolean,
): Promise<unknown> {
  if (family && response.status === 412) {
    throw new UpstreamRiskControlError(family, { kind: "http_412" });
  }
  if (!response.ok) {
    throw new NetworkError(`Bilibili request failed with HTTP ${response.status}`, undefined, undefined, response.status);
  }

  const payload = await parseBoundedJsonResponse<unknown>(
    response,
    Math.min(maxResponseBytes, SECURITY_LIMITS.httpJsonBytes),
    signed ? "bilibili_wbi_json" : "bilibili_plain_json",
  );
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("code" in payload)) {
    throw new UpstreamResponseError("Invalid Bilibili API response");
  }
  const { code } = payload;
  const message = "message" in payload ? payload.message : undefined;
  if (code === 0) return "data" in payload ? payload.data : undefined;
  if (family && code === -352) throw new UpstreamRiskControlError(family, { kind: "risk_352" });
  if (code === -101) {
    logger.warn("Bilibili credentials appear expired", { code }, { type: "bilibili-http", code: "COOKIE_EXPIRED" });
    throw new BilibiliAPIError(
      `${CREDENTIAL_EXPIRED_EN} ${CREDENTIAL_EXPIRED_RECOVERY_EN}`,
      "COOKIE_EXPIRED",
      undefined,
      { code },
    );
  }
  if (code === -404 && message === "啥都木有") {
    throw new CommentsDisabledError("该视频的评论功能已被禁用或限制访问");
  }
  if (code === -403) {
    if (isExplicitPaidVideoDenial(path, message)) throw new PaidVideoError("该视频为付费内容，无法获取完整信息");
    throw new BilibiliAPIError("Bilibili denied access to this resource.", "ACCESS_DENIED", undefined, { code });
  }
  throw new BilibiliAPIError("Bilibili API returned an error.", "API_ERROR", undefined, {
    code: typeof code === "number" ? code : undefined,
  });
}

function requestBilibili(
  path: string,
  params: Record<string, string | number> | undefined,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  maxResponseBytes: number,
  signed: boolean,
): Promise<unknown> {
  const family = endpointFamily(path);
  const send = async (operation: HttpOperationContext, additionalHeaders: Record<string, string>) => {
    let query = params;
    if (signed) {
      const { mixKey } = await getWBI(operation);
      const withTimestamp = { ...params, timestamp: Math.floor(Date.now() / 1000) };
      query = { ...withTimestamp, w_rid: generateWBISign(withTimestamp, mixKey) };
    }
    return throttledFetch(async (controller) => {
      const url = new URL(path, BASE_URL);
      for (const [key, value] of Object.entries(query ?? {})) {
        url.searchParams.append(key, String(value));
      }
      const response = await fetch(url.toString(), {
        headers: {
          "User-Agent": config.userAgent,
          Referer: config.referer,
          Accept: "application/json",
          ...additionalHeaders,
        },
        redirect: "manual",
        signal: controller.signal,
      });
      return readApiResponse(response, path, family, maxResponseBytes, signed);
    }, operation);
  };

  if (!family) return retryableFetch((operation) => send(operation, headers), signal);
  return runWithUpstreamRisk(family, async (risk) => {
    const operation = { signal: getOperationSignal(signal), deadlineAt: risk.deadlineAt };
    try {
      return await retryableFetch(() => send(operation, headers), operation.signal, operation.deadlineAt);
    } catch (error) {
      if (!(error instanceof UpstreamRiskControlError) || error.causeKind !== "risk_352" ||
        risk.refreshed || Date.now() >= operation.deadlineAt
      ) throw error;

      throwIfAborted(operation.signal);
      risk.refreshed = true;
      clearBuvidCache();
      clearWbiCache();
      const usesBuvid = path === "/x/player/wbi/v2" || path === "/x/player/v2" ||
        path === "/x/v2/reply/main" || /(?:^|;\s*)buvid[34]=/i.test(headers.Cookie ?? "");
      const refreshed = usesBuvid ? await withBuvidHeaders(headers, operation) : headers;
      return send(operation, refreshed);
    }
  });
}

export function fetchWithWBI(
  path: string,
  params: Record<string, string | number>,
  additionalHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  return requestBilibili(path, { ...params }, additionalHeaders, signal, SECURITY_LIMITS.httpJsonBytes, true);
}

export function fetchWithoutWBI(
  path: string,
  params?: Record<string, string | number>,
  additionalHeaders: Record<string, string> = {},
  signal?: AbortSignal,
  maxResponseBytes: number = SECURITY_LIMITS.httpJsonBytes,
): Promise<unknown> {
  return requestBilibili(path, params, additionalHeaders, signal, maxResponseBytes, false);
}
