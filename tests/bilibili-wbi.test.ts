import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

import { SECURITY_LIMITS } from "../src/security/limits.js";
import { buildWBIQuery, generateWBISign, getMixKey, getWBI } from "../src/bilibili/wbi.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("performs one WBI bootstrap attempt so the outer request owns retries", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () =>
    new Response(null, { status: 503, statusText: "Service Unavailable" }),
  );
  vi.stubGlobal("fetch", fetchMock);

  const result = getWBI().catch((error: unknown) => error);

  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ statusCode: 503 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("normalizes a WBI AbortError without nesting retries", async () => {
  vi.useFakeTimers();
  const abortError = new DOMException("The operation was aborted.", "AbortError");
  const fetchMock = vi.fn(async () => {
    throw abortError;
  });
  vi.stubGlobal("fetch", fetchMock);

  const result = getWBI().catch((error: unknown) => error);

  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ name: "TimeoutError" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("does not retry a non-retryable WBI HTTP status", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () =>
    new Response(null, { status: 403, statusText: "Forbidden" }),
  );
  vi.stubGlobal("fetch", fetchMock);

  const result = getWBI().catch((error: unknown) => error);

  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ statusCode: 403 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("normalizes a WBI transport failure and clears its request timeout", async () => {
  vi.useFakeTimers();
  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
  const fetchMock = vi.fn(async () => {
    throw new TypeError("fetch failed");
  });
  vi.stubGlobal("fetch", fetchMock);

  const result = getWBI().catch((error: unknown) => error);

  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({
    name: "NetworkError",
    statusCode: undefined,
  });
  expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("rejects a WBI bootstrap redirect without following its Location", async () => {
  const fetchMock = vi.fn(async () =>
    new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1/private" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);

  await expect(getWBI()).rejects.toMatchObject({
    name: "NetworkError",
    statusCode: 302,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
});

it("rejects a WBI bootstrap body above 256 KiB before parsing it", async () => {
  const fetchMock = vi.fn(async () =>
    new Response("{}", {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(SECURITY_LIMITS.wbiBootstrapBytes + 1),
      },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);

  await expect(getWBI()).rejects.toMatchObject({
    name: "ResourceLimitError",
    resource: "wbi_bootstrap_json",
    limit: SECURITY_LIMITS.wbiBootstrapBytes,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("derives the 32-character WBI mixin key per Bilibili specification", () => {
  // Official Bilibili WBI reference vector from bilibili-API-collect
  const imgKey = "7cd084941338484aae1ad9425b84077c";
  const subKey = "4932caff0ff746eab6f01bf08b70ac45";
  const mixinKey = getMixKey(imgKey, subKey);

  expect(mixinKey).toHaveLength(32);
  expect(mixinKey).toBe("ea1db124af3c7062474693fa704f4ff8");
});

it("sorts, filters [!'()*], and percent-encodes WBI query parameters for signing", () => {
  const mixinKey = "ea1db124af3c7062474693fa704f4ff8";
  const params = {
    foo: "114",
    bar: "514",
    baz: "1919810",
    note: "a b!'()*c",
    wts: 1702204169,
  };

  const query = buildWBIQuery(params);
  expect(query).toBe("bar=514&baz=1919810&foo=114&note=a%20bc&wts=1702204169");
  expect(generateWBISign(params, mixinKey)).toBe(
    createHash("md5").update(query + mixinKey).digest("hex"),
  );
});

it("sends wts (not timestamp) and matching signed query string in fetchWithWBI", async () => {
  vi.resetModules();
  const imgKey = "7cd084941338484aae1ad9425b84077c";
  const subKey = "4932caff0ff746eab6f01bf08b70ac45";
  const mixinKey = "ea1db124af3c7062474693fa704f4ff8";
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            wbi_img: {
              img_url: `https://i0.hdslb.com/bfs/wbi/${imgKey}.png`,
              sub_url: `https://i0.hdslb.com/bfs/wbi/${subKey}.png`,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  vi.stubGlobal("fetch", fetchMock);

  const { fetchWithWBI } = await import("../src/bilibili/http.js");
  await expect(
    fetchWithWBI("/x/space/wbi/arc/search", {
      mid: 946974,
      keyword: "AI 觉醒!",
    }),
  ).resolves.toEqual({ ok: true });

  const requestUrl = String(fetchMock.mock.calls[1]?.[0]);
  const parsed = new URL(requestUrl);
  expect(parsed.searchParams.has("wts")).toBe(true);
  expect(parsed.searchParams.has("timestamp")).toBe(false);
  expect(requestUrl).toContain("keyword=AI%20%E8%A7%89%E9%86%92");
  expect(requestUrl).not.toContain("!");

  const rawQuery = parsed.search.slice(1);
  const [signedPart, wRidPart] = rawQuery.split("&w_rid=");
  expect(wRidPart).toBe(
    createHash("md5").update(signedPart + mixinKey).digest("hex"),
  );
});

it("skips undefined params in buildWBIQuery and strips any stray w_rid in fetchWithWBI", async () => {
  expect(
    buildWBIQuery({
      a: 1,
      b: undefined as unknown as string,
      c: "ok",
    }),
  ).toBe("a=1&c=ok");

  vi.resetModules();
  const imgKey = "7cd084941338484aae1ad9425b84077c";
  const subKey = "4932caff0ff746eab6f01bf08b70ac45";
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            wbi_img: {
              img_url: `https://i0.hdslb.com/bfs/wbi/${imgKey}.png`,
              sub_url: `https://i0.hdslb.com/bfs/wbi/${subKey}.png`,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  vi.stubGlobal("fetch", fetchMock);

  const { fetchWithWBI } = await import("../src/bilibili/http.js");
  await fetchWithWBI("/x/space/wbi/acc/info", { mid: 946974, w_rid: "stale" });

  const requestUrl = String(fetchMock.mock.calls[1]?.[0]);
  const parsed = new URL(requestUrl);
  expect(parsed.searchParams.getAll("w_rid")).toHaveLength(1);
  expect(parsed.searchParams.get("w_rid")).not.toBe("stale");
});
