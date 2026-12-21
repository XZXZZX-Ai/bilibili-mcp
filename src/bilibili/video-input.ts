import { createAbortError } from "../security/operation-context.js";
import { FakeIpDnsError, pinnedB23Fetch } from "../security/pinned-https.js";
import { containsBVId } from "../utils/bvid.js";
import { NetworkError, ShortLinkFakeIpDnsError, TimeoutError, UpstreamRiskControlError, ValidationError } from "../utils/errors.js";
import { sanitizeBVInput } from "../utils/sanitization.js";
import { throttledFetch } from "./http.js";
import { runWithUpstreamRisk } from "./upstream-risk.js";

const SHORT_HOST = "b23.tv";
const VIDEO_HOSTS = new Set(["www.bilibili.com", "m.bilibili.com", "bilibili.com"]);
const SHORT_PATH = /^\/[A-Za-z0-9_-]+\/?$/;
const VIDEO_PATH = /^\/video\/(BV[A-Za-z0-9]{10})\/?$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SHORT_LINK_REQUESTS = 3;
const TIMEOUT_MS = 5_000;

function isCredentialFreeHttps(url: URL): boolean {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

async function followShortLink(url: URL, signal: AbortSignal | undefined, deadlineAt: number): Promise<string> {
  for (let hop = 0; hop < MAX_SHORT_LINK_REQUESTS; hop += 1) {
    // The path identifies the short link. Drop query and fragment before each request.
    url.search = "";
    url.hash = "";
    const { status, location } = await readRedirect(url, signal, deadlineAt);
    if (!REDIRECT_STATUSES.has(status)) {
      if (status === 412) throw new UpstreamRiskControlError("short_link", { kind: "http_412" });
      if (status === 429 || status >= 500) {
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
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.hostname !== SHORT_HOST && (containsBVId(input) || !/b23\.tv/i.test(input))) {
    return useInput(sanitizeBVInput(input));
  }

  const invalidLink = "Expected an HTTPS b23.tv video share link or a Bilibili BV ID.";
  if (!/^https:\/\//i.test(text) || /[\s\\\x00-\x1f\x7f]/.test(text) || !url) {
    throw new ValidationError(invalidLink);
  }
  if (url.hostname !== SHORT_HOST || !isCredentialFreeHttps(url) || !SHORT_PATH.test(url.pathname)) {
    throw new ValidationError(invalidLink);
  }
  return resolveShortLink(url, signal).then(useInput);
}

async function resolveShortLink(url: URL, signal?: AbortSignal): Promise<string> {
  try {
    return await runWithUpstreamRisk("short_link", () => followShortLink(url, signal, Date.now() + TIMEOUT_MS));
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
