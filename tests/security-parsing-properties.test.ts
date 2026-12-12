import "./fixtures/on-demand.js";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_ASR_STDOUT_BYTES, parseAsrNdjson } from "../src/asr/transcription.js";
import {
  decodeCreatorContentCursor, encodeCreatorContentCursor, encodeCreatorDynamicsCursor,
  getBilibiliCreatorContent,
} from "../src/bilibili/creator-content.js";
import {
  decodeFavoritesCursor, encodeFavoritesCursor, listBilibiliFavoriteVideos,
} from "../src/bilibili/favorites.js";
import { validatePlaybackMediaUrl } from "../src/bilibili/playback.js";
import { sessionTranscriptCache } from "../src/bilibili/session-transcript-cache.js";
import { getVideoTranscriptData } from "../src/bilibili/subtitle.js";
import { isPublicIpAddress, resolvePinnedAddress } from "../src/security/pinned-https.js";
import { extractBVId } from "../src/utils/bvid.js";
import { AsrError, ValidationError } from "../src/utils/errors.js";
import { redactSecrets } from "../src/utils/logger.js";
import { sanitizeBVInput } from "../src/utils/sanitization.js";
import { validateBVInput } from "../src/utils/validation.js";

const { getBody } = vi.hoisted(() => ({ getBody: vi.fn() }));
vi.mock("../src/bilibili/client.js", () => ({
  getVideoSubtitle: async () => ({
    subtitle: { subtitles: [{ lan: "en", lan_doc: "English", subtitle_url: "//fixture.test/captions" }] },
  }),
  getSubtitleContent: getBody,
  resolvePartCid: async () => ({
    cid: 7,
    videoData: { cid: 7, title: "Offline fixture" },
    pages: [{ page: 2, cid: 7 }, { page: 1, cid: 2 }],
  }),
  matchPartIdentity: () => ({ page: 2 }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  sessionTranscriptCache.clear();
});

const options = { numRuns: 64, seed: 352_412 };
const alphabet = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];
const word = (minLength: number, maxLength: number) => fc.string({
  unit: fc.constantFrom(...alphabet), minLength, maxLength,
});
const positive = fc.integer({ min: 1, max: 1_000_000 });

it("round-trips BVID casing and sanitizes controls or rejects invalid inputs", () => {
  fc.assert(fc.property(word(10, 10), fc.integer({ min: 0, max: 31 }), (suffix, code) => {
    const bvid = "BV" + suffix;
    const url = "https://www.bilibili.com/video/" + bvid + "/?p=2";
    const validInputs = [bvid, url, url + String.fromCharCode(code)];
    expect(validInputs).toHaveLength(3);
    for (const input of validInputs) {
      validateBVInput(input);
      const sanitized = sanitizeBVInput(input);
      expect(sanitized).not.toMatch(/[\x00-\x1f\x7f]/);
      expect(extractBVId(sanitized)).toBe(bvid);
    }
    expect(() => validateBVInput(url + "x".repeat(257))).toThrow(ValidationError);
    expect(() => extractBVId("https://www.bilibili.com/video/BV?" + suffix)).toThrow(ValidationError);
  }), options);
});

it("accepts allowlisted HTTPS and rejects unsafe media URLs and addresses", async () => {
  await fc.assert(fc.asyncProperty(word(1, 18), fc.integer({ min: 1, max: 254 }), async (name, octet) => {
    const host = name.toLowerCase() + ".bilivideo.com";
    const valid = "https://" + host + "/audio.m4s";
    expect(validatePlaybackMediaUrl(valid)).toBe(valid);
    expect(validatePlaybackMediaUrl(valid.replace(".com/", ".cn/"))).toContain(".bilivideo.cn");
    const addresses = [
      "127.0.0." + octet, "10.1.2." + octet, "192.168.1." + octet,
      "169.254.0." + octet, "198.18.0." + octet, "198.19.0." + octet,
      "::1", "fe80::12", "fd00::12", "::ffff:127.0.0.1",
    ];
    expect(addresses).toHaveLength(10);
    for (const address of addresses) {
      expect(isPublicIpAddress(address)).toBe(false);
      const family = address.includes(":") ? 6 : 4;
      const literal = family === 6 ? "[" + address + "]" : address;
      expect(() => validatePlaybackMediaUrl("https://" + literal + "/audio")).toThrow(AsrError);
      await expect(resolvePinnedAddress(host, async () => [{ address, family }])).rejects.toThrow();
    }
    expect(() => validatePlaybackMediaUrl("http://" + host + "/audio")).toThrow(AsrError);
    expect(() => validatePlaybackMediaUrl("https://name:fixture@" + host + "/audio")).toThrow(AsrError);
    expect(() => validatePlaybackMediaUrl("https://" + host + ":8443/audio")).toThrow(AsrError);
    expect(() => validatePlaybackMediaUrl("https://" + host + ".fixture.test/audio")).toThrow(AsrError);
  }), options);
});

function flipBit(token: string, index: number, bit: number) {
  const bytes = Buffer.from(token, "base64url");
  bytes[index % bytes.length] ^= 1 << bit;
  return bytes.toString("base64url");
}

it("round-trips cursors and rejects corruption, cross-query binding and prototype keys", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error("Unexpected fixture request"); });
  vi.stubGlobal("fetch", fetch);
  await fc.assert(fc.asyncProperty(positive, positive, positive, fc.nat(), fc.integer({ min: 0, max: 7 }),
    async (mid, page, container, index, bit) => {
      const favorite = encodeFavoritesCursor(container, page);
      const creator = encodeCreatorContentCursor(mid, "collections", page, container);
      const offset = String.fromCharCode(34, 92).repeat(48);
      const dynamic = encodeCreatorDynamicsCursor(mid, offset);
      expect(dynamic.length).toBeLessThanOrEqual(256);
      expect(decodeFavoritesCursor(favorite)).toEqual({ folderId: container, page });
      expect(decodeCreatorContentCursor(creator)).toEqual({ mid, page, section: "collections", container_id: container });
      expect(decodeCreatorContentCursor(dynamic)).toEqual({ mid, section: "dynamics", offset });
      const candidates = [favorite, creator, dynamic];
      expect(candidates).toHaveLength(3);
      for (const token of candidates) {
        const decode = token === favorite ? decodeFavoritesCursor : decodeCreatorContentCursor;
        expect(() => decode(flipBit(token, index, bit))).toThrow(ValidationError);
        expect(() => decode(token.slice(0, -2))).toThrow(ValidationError);
        expect(() => decode(token + "=")).toThrow(ValidationError);
        expect(() => decode(token + "x".repeat(257))).toThrow(ValidationError);
      }
      const prototypeKeys = ["__proto__", "constructor"];
      expect(prototypeKeys).toHaveLength(2);
      for (const key of prototypeKeys) {
        const malformed = (payload: object) => Buffer.from(JSON.stringify({ ...payload, [key]: {} })).toString("base64url");
        await expect(listBilibiliFavoriteVideos(malformed({ version: 1, folder_id: container, page }))).rejects.toThrow(ValidationError);
        await expect(getBilibiliCreatorContent(mid, "collections",
          malformed({ version: 1, mid, section: "collections", page, container_id: container }), container,
        )).rejects.toThrow(ValidationError);
      }
      await expect(getBilibiliCreatorContent(mid + 1, "collections", creator, container)).rejects.toThrow(ValidationError);
      await expect(getBilibiliCreatorContent(mid, "series", creator, container)).rejects.toThrow(ValidationError);
      await expect(getBilibiliCreatorContent(mid, "collections", creator, container + 1)).rejects.toThrow(ValidationError);
    }), options);
  expect(fetch).not.toHaveBeenCalled();
});

it("filters by overlap and searches each segment once with in-range context", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.boolean(), { minLength: 3, maxLength: 30 }), fc.nat(28), fc.nat(29),
    fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 5 }),
    async (found, left, right, maxMatches, contextSize) => {
      sessionTranscriptCache.clear();
      const anchor = left % (found.length - 1);
      const body = found.map((hit, i) => ({
        from: 2 * i, to: 2 * i + 1, content: "#" + i + "# " + (hit || i === anchor ? "Needle needle" : "other"),
      }));
      const start = 2 * anchor + 0.5;
      const end = Math.min(2 * body.length, start + right);
      const eligible = body.filter(({ from, to }) => to >= start && from <= end);
      expect(eligible.length).toBeGreaterThan(0);
      const allMatches = eligible.filter((cue) => cue.content.endsWith("Needle needle"));
      const expected = allMatches.slice(0, maxMatches);
      getBody.mockResolvedValueOnce({ body });
      const bvid = "BV1T6PQzQErF";
      const sliced = await getVideoTranscriptData(bvid, undefined, false, 2, false, start, end);
      expect(sliced.transcript.split("\n")).toEqual(eligible.map((cue) => cue.content));
      const result = await getVideoTranscriptData(bvid, undefined, false, 2, false, start, end, {
        query: "needle", max_matches: maxMatches, context_segments: contextSize,
      });
      expect(result.total_matches).toBe(allMatches.length);
      expect(result.returned_matches).toBe(expected.length);
      expect(result.truncated).toBe(allMatches.length > expected.length);
      expect(expected.length).toBeGreaterThan(0);
      expect(result.matches).toHaveLength(expected.length);
      expect(result.matches?.map((row) => row.content)).toEqual(expected.map((cue) => cue.content));
      for (const [index, cue] of expected.entries()) {
        const row = result.matches?.[index];
        const url = new URL(result.source_url);
        url.searchParams.set("t", String(cue.from));
        expect(row).toMatchObject({ start_seconds: cue.from, end_seconds: cue.to, timestamp_url: url.toString() });
        const at = eligible.indexOf(cue);
        const context = eligible.slice(Math.max(0, at - contextSize), at + contextSize + 1);
        expect(row?.context.match(/#\d+#/g)).toEqual(context.map((segment) => segment.content.split(" ")[0]));
      }
    },
  ), options);
});

function ndjson(rows: object[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function expectInvalidAsr(output: string) {
  expect(() => parseAsrNdjson(output)).toThrow(expect.objectContaining({ code: "ASR_OUTPUT_INVALID" }));
}

it("parses generated ASR streams and rejects structural and size violations", () => {
  fc.assert(fc.property(fc.array(word(1, 30), { minLength: 2, maxLength: 18 }), (texts) => {
    const meta = { type: "meta", language: "zh" };
    const rows = texts.map((text, i) => ({ type: "segment", start: i, end: i + 1, text: "\u202e" + text + "\u200b" }));
    const done = { type: "done", count: texts.length };
    const output = ndjson([meta, ...rows, done]);
    expect(parseAsrNdjson(output)).toEqual({
      language: "zh",
      segments: texts.map((content, i) => ({ from: i, to: i + 1, content })),
    });
    expectInvalidAsr(ndjson([meta, ...rows, { ...done, count: texts.length + 1 }]));
    expectInvalidAsr(ndjson([meta, ...[...rows].reverse(), done]));
    expectInvalidAsr(ndjson([{ ...meta, extra: true }, ...rows, done]));
    expectInvalidAsr("\n" + output);
    expectInvalidAsr(output.slice(0, -3));
  }), options);
  fc.assert(fc.property(fc.integer({ min: 1, max: 24 }), (extra) => {
    expectInvalidAsr("x".repeat(MAX_ASR_STDOUT_BYTES + extra));
  }), { ...options, numRuns: 8 });
});

it("redacts generated credential and authentication values in objects and strings", () => {
  fc.assert(fc.property(word(16, 40), (secret) => {
    const cookieValue = secret + "'extra";
    const lines = [
      "SESSDATA=" + cookieValue + "; bili_jct=" + cookieValue + "; DedeUserID=" + secret,
      "Cookie: custom=" + secret,
      "Authorization: Bearer " + secret,
      "API_KEY=" + secret,
      JSON.stringify({ Cookie: cookieValue, "X-API-Key": secret, API_TOKEN: secret }),
    ];
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(redactSecrets(line)).not.toContain(secret);
      expect(redactSecrets(line)).not.toContain("extra");
      expect(redactSecrets(line)).toContain("***");
    }
    expect(redactSecrets({ Cookie: secret, API_KEY: secret, API_TOKEN: secret }))
      .toEqual({ Cookie: "***", API_KEY: "***", API_TOKEN: "***" });
  }), options);
});
