import { createAbortError } from "../security/operation-context.js";
import { FakeIpDnsError, pinnedB23Fetch } from "../security/pinned-https.js";
import { containsBVId } from "../utils/bvid.js";
import { NetworkError, ShortLinkFakeIpDnsError, TimeoutError, ValidationError } from "../utils/errors.js";
import { sanitizeBVInput } from "../utils/sanitization.js";
import { throttledFetch } from "./http.js";

const SHORT_HOST = "b23.tv";
const VIDEO_HOSTS = new Set(["www.bilibili.com", "m.bilibili.com", "bilibili.com"]);
const SHORT_PATH = /^\/[A-Za-z0-9_-]+\/?$/;
const VIDEO_PATH = /^\/video\/(BV[A-Za-z0-9]{10})\/?$/;
const VIDEO_PATH_PREFIX = /^\/(?:s\/)?video(?:\/|$)/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SHORT_LINK_REQUESTS = 3;
const TIMEOUT_MS = 5_000;
const INVALID_LINK_MESSAGE =
  "Expected an HTTPS b23.tv video share link or a Bilibili BV ID.";
// 分享文本中拒绝控制字符（C0/DEL/C1）、零宽/方向控制字符、BOM 以及常见危险元字符（< > \ `）
const UNSAFE_SHARE_TEXT_CHARS =
  /[\x00-\x1f\x7f\u0080-\u009f<>\\`\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
// 匹配独立边界后的完整 ASCII URL token，遇到空白或非 ASCII（如中文标点）自然截断
const EMBEDDED_URL_PATTERN = /(?<![\x21-\x7e])https?:\/\/[\x21-\x7e]+/gi;
// 拒绝以 b23.tv 开头且后续仅含 ASCII 空白与文本的畸形短链（如 "https://b23.tv/sh ort"）
const ASCII_SPACE_SPLIT_B23_URL =
  /^https?:\/\/b23\.tv\/[\x21-\x7e]*\s+[\x20-\x7e]+$/i;

function hasLoneSurrogate(text: string): boolean {
  for (const ch of text) {
    const codePoint = ch.codePointAt(0)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasUnsafeShareTextChars(text: string): boolean {
  return UNSAFE_SHARE_TEXT_CHARS.test(text) || hasLoneSurrogate(text);
}

function isStandaloneAsciiUrl(text: string): boolean {
  return /^[\x21-\x7e]+$/.test(text) && URL.canParse(text);
}

function isCredentialFreeHttps(url: URL): boolean {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

function isOfficialVideoUrl(url: URL): boolean {
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.port &&
    !url.username &&
    !url.password &&
    VIDEO_HOSTS.has(url.hostname.toLowerCase()) &&
    VIDEO_PATH_PREFIX.test(url.pathname)
  );
}

function isValidShortLinkUrl(rawToken: string, url: URL): boolean {
  return (
    /^https:\/\//i.test(rawToken) &&
    !/[\s\\\x00-\x1f\x7f]/.test(rawToken) &&
    url.hostname.toLowerCase() === SHORT_HOST &&
    isCredentialFreeHttps(url) &&
    SHORT_PATH.test(url.pathname)
  );
}

async function followShortLink(url: URL, signal: AbortSignal | undefined, deadlineAt: number): Promise<string> {
  for (let hop = 0; hop < MAX_SHORT_LINK_REQUESTS; hop += 1) {
    // The path identifies the short link. Drop query and fragment before each request.
    url.search = "";
    url.hash = "";
    const { status, location } = await readRedirect(url, signal, deadlineAt);
    if (!REDIRECT_STATUSES.has(status)) {
      if (status === 412 || status === 429 || status >= 500) {
        throw new NetworkError("Bilibili short-link request failed", undefined, undefined, status);
      }
      throw new ValidationError("The b23.tv link did not redirect to a video. It may have expired.");
    }
    if (!location || !URL.canParse(location, url)) {
      throw new ValidationError("The b23.tv link returned an invalid redirect.");
    }
    const target = new URL(location, url);
    if (isCredentialFreeHttps(target)) {
      if (VIDEO_HOSTS.has(target.hostname)) {
        const match = VIDEO_PATH.exec(target.pathname);
        if (match) return match[1];
      }
      if (target.hostname === SHORT_HOST && SHORT_PATH.test(target.pathname)) {
        url = target;
        continue;
      }
    }
    throw new ValidationError("The b23.tv link must lead to an official Bilibili video URL with a BV ID in its path.");
  }
  throw new ValidationError("The b23.tv link exceeded the redirect limit.");
}

export function withResolvedVideoInput<T>(
  input: string,
  signal: AbortSignal | undefined,
  useInput: (videoInput: string) => Promise<T>,
): Promise<T> {
  const text = input.trim();
  const directUrl = isStandaloneAsciiUrl(text) ? new URL(text) : undefined;
  if (directUrl !== undefined) {
    const host = directUrl.hostname.toLowerCase();
    if (host === SHORT_HOST) {
      if (!isValidShortLinkUrl(text, directUrl)) {
        throw new ValidationError(INVALID_LINK_MESSAGE);
      }
      return resolveShortLink(directUrl, signal).then(useInput);
    }
    if (VIDEO_HOSTS.has(host)) {
      return useInput(sanitizeBVInput(input));
    }
    if (/b23\.tv/i.test(text)) {
      throw new ValidationError(INVALID_LINK_MESSAGE);
    }
    return useInput(sanitizeBVInput(input));
  }

  // 非纯 URL 文本：安全提取 Bilibili 分享文案中嵌入的官方视频链接或 b23.tv 短链
  const embeddedMatches = [...text.matchAll(EMBEDDED_URL_PATTERN)];
  if (embeddedMatches.length > 0) {
    if (hasUnsafeShareTextChars(input)) {
      throw new ValidationError("Input contains unsafe characters");
    }

    const officialVideoTokens: string[] = [];
    const validShortMatches: Array<{ url: URL; start: number; end: number }> = [];
    const invalidB23Tokens: string[] = [];

    for (const match of embeddedMatches) {
      const token = match[0];
      const start = match.index ?? 0;
      const end = start + token.length;
      if (!URL.canParse(token)) {
        if (/b23\.tv/i.test(token)) invalidB23Tokens.push(token);
        continue;
      }
      const parsed = new URL(token);
      if (isOfficialVideoUrl(parsed)) {
        officialVideoTokens.push(token);
      } else if (isValidShortLinkUrl(token, parsed)) {
        validShortMatches.push({ url: parsed, start, end });
      } else if (/b23\.tv/i.test(token)) {
        invalidB23Tokens.push(token);
      }
    }

    if (invalidB23Tokens.length > 0) {
      throw new ValidationError(INVALID_LINK_MESSAGE);
    }
    if (validShortMatches.length > 0) {
      if (
        validShortMatches.length !== 1 ||
        officialVideoTokens.length > 0 ||
        ASCII_SPACE_SPLIT_B23_URL.test(text)
      ) {
        throw new ValidationError(INVALID_LINK_MESSAGE);
      }
      const [{ url, start, end }] = validShortMatches;
      const outsideShortToken = `${text.slice(0, start)}${text.slice(end)}`;
      if (/b23\.tv/i.test(outsideShortToken)) {
        throw new ValidationError(INVALID_LINK_MESSAGE);
      }
      return resolveShortLink(url, signal).then(useInput);
    }
    if (officialVideoTokens.length === 1) {
      return useInput(sanitizeBVInput(officialVideoTokens[0]));
    }
    if (officialVideoTokens.length > 1) {
      throw new ValidationError("Input contains multiple Bilibili video URLs");
    }
  }

  if (containsBVId(input) || !/b23\.tv/i.test(input)) {
    return useInput(sanitizeBVInput(input));
  }
  throw new ValidationError(INVALID_LINK_MESSAGE);
}

async function resolveShortLink(url: URL, signal?: AbortSignal): Promise<string> {
  try {
    return await followShortLink(url, signal, Date.now() + TIMEOUT_MS);
  } catch (error) {
    if (error instanceof TimeoutError) {
      throw new TimeoutError("Bilibili short-link resolution timed out", TIMEOUT_MS);
    }
    throw error;
  }
}

function readRedirect(url: URL, signal: AbortSignal | undefined, deadlineAt: number) {
  return throttledFetch(async (controller) => {
    // DNS lookup may outlive cancellation; the pinned transport prevents a late connection.
    let onAbort: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(createAbortError());
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const read = async () => {
      const response = await pinnedB23Fetch(url, controller.signal).catch((error: unknown) => {
        if (controller.signal.aborted) throw createAbortError();
        if (error instanceof FakeIpDnsError) throw new ShortLinkFakeIpDnsError();
        throw new NetworkError("Bilibili short-link request failed");
      });
      const result = { status: response.status, location: response.headers.get("location") };
      await response.body?.cancel();
      return result;
    };
    try {
      return await Promise.race([read(), aborted]);
    } finally {
      controller.signal.removeEventListener("abort", onAbort!);
    }
  }, { signal, deadlineAt });
}
