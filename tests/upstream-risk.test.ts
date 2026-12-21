import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const search = "/x/web-interface/wbi/search/type";
const nav = "/x/web-interface/nav";
const player = "/x/player/wbi/v2";
const fingerprint = "/x/frontend/finger/spi";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv("BILIBILI_RATE_LIMIT_MS", "1");
  vi.stubEnv("BILIBILI_REQUEST_TIMEOUT_MS", "1000");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("keeps a short-link cooldown independent of the video endpoint family", async () => {
  const { runWithUpstreamRisk } = await import("../src/bilibili/upstream-risk.js");
  const { UpstreamRiskControlError } = await import("../src/utils/errors.js");
  const blocked = vi.fn(async () => { throw new UpstreamRiskControlError("short_link", { kind: "http_412" }); });
  await expect(runWithUpstreamRisk("short_link", blocked)).rejects.toMatchObject({ statusCode: 412 });
  await expect(runWithUpstreamRisk("short_link", blocked)).rejects.toMatchObject({ statusCode: 412 });
  await expect(runWithUpstreamRisk("short_link", blocked)).rejects.toMatchObject({ causeKind: "cooldown", endpointFamily: "short_link" });
  expect(blocked).toHaveBeenCalledTimes(2);
  await expect(runWithUpstreamRisk("video", async () => "direct video")).resolves.toBe("direct video");
  await vi.advanceTimersByTimeAsync(15_000);
  await expect(runWithUpstreamRisk("short_link", async () => "recovered")).resolves.toBe("recovered");
});

async function settle<T>(promise: Promise<T>) {
  const outcome = promise.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10);
  return await outcome;
}

function keys(n: number) {
  return {
    img_url: "https://fixture.test/" + String(n).repeat(32) + ".png",
    sub_url: "https://fixture.test/" + String(n + 1).repeat(32) + ".png",
  };
}

it("refreshes both bootstrap caches and the buvid header once on a player -352", async () => {
  const { getVideoSubtitle } = await import("../src/bilibili/video-api.js");
  const observed: Array<{ cookie: string | null; signature: string | null }> = [];
  let fingerprintReads = 0;
  let wbiReads = 0;
  const fetchMock = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === fingerprint) {
      fingerprintReads++;
      return Response.json({ code: 0, data: { b_3: "b3-" + fingerprintReads, b_4: "b4-" + fingerprintReads } });
    }
    if (url.pathname === nav) return Response.json({ code: 0, data: { wbi_img: keys(++wbiReads) } });
    if (url.pathname === player) {
      observed.push({ cookie: new Headers(options?.headers).get("cookie"), signature: url.searchParams.get("w_rid") });
      if (observed.length === 1) return Response.json({ code: -352 });
      return Response.json({ code: 0, data: { subtitle: { subtitles: [
        { id: 1, lan: "en", lan_doc: "English", subtitle_url: "//aisubtitle.hdslb.com/fixture.json" },
      ] } } });
    }
    throw new Error("Unexpected fixture endpoint");
  });
  vi.stubGlobal("fetch", fetchMock);
  expect(await settle(getVideoSubtitle("BV1T6PQzQErF", 1))).toMatchObject({
    subtitle: { subtitles: [{ id: 1 }] },
  });
  expect(observed).toHaveLength(2);
  expect(fingerprintReads).toBe(2);
  expect(wbiReads).toBe(2);
  expect(observed.map(({ cookie }) => cookie)).toEqual(["buvid3=b3-1; buvid4=b4-1", "buvid3=b3-2; buvid4=b4-2"]);
  expect(observed[0].signature).toMatch(/^[a-f0-9]{32}$/);
  expect(observed[1].signature).toMatch(/^[a-f0-9]{32}$/);
  expect(observed[0].signature).not.toBe(observed[1].signature);
});

it("counts only final risk outcomes, isolates families, and allows one half-open probe", async () => {
  const { fetchWithoutWBI, checkLoginStatus } = await import("../src/bilibili/http.js");
  let searchCalls = 0;
  let status = 412;
  let releaseProbe = (_response: Response) => { throw new Error("Probe not started"); };
  let holdProbe = false;
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    switch (new URL(String(input)).pathname) {
      case search:
        searchCalls++;
        return holdProbe ? new Promise<Response>((resolve) => { releaseProbe = resolve; }) :
          status === 200 ? Response.json({ code: 0, data: "okay" }) : new Response(null, { status });
      case nav:
        return Response.json({ code: 0, data: { isLogin: true } });
      case "/x/player/v2":
        return Response.json({ code: 0, data: "video still available" });
      default:
        throw new Error("Unexpected fixture endpoint");
    }
  });
  vi.stubGlobal("fetch", fetchMock);

  for (let i = 0; i < 2; i++) {
    expect(await settle(fetchWithoutWBI(search))).toMatchObject({
      name: "UpstreamRiskControlError", causeKind: "http_412", endpointFamily: "search",
    });
  }
  expect(searchCalls).toBe(2);
  expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "cooldown", retryAfterSeconds: 15 });
  expect(await settle(fetchWithoutWBI("/x/player/v2"))).toBe("video still available");
  expect(await settle(checkLoginStatus())).toEqual({ isLogin: true });
  expect(searchCalls).toBe(2);

  await vi.advanceTimersByTimeAsync(15_000);
  holdProbe = true;
  const probe = settle(fetchWithoutWBI(search));
  await vi.advanceTimersByTimeAsync(1);
  expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "cooldown" });
  expect(searchCalls).toBe(3);
  releaseProbe(new Response(null, { status: 412 }));
  expect(await probe).toMatchObject({ causeKind: "http_412" });
  expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "cooldown", retryAfterSeconds: 30 });

  await vi.advanceTimersByTimeAsync(30_000);
  holdProbe = false;
  status = 200;
  expect(await settle(fetchWithoutWBI(search))).toBe("okay");
  status = 412;
  expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "http_412" });
  expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "http_412" });
  expect(searchCalls).toBe(6);
});

it("counts one failure per exhausted -352 recovery and resets on credentials changing", async () => {
  const { searchBilibiliVideos } = await import("../src/bilibili/search.js");
  const { credentialManager } = await import("../src/utils/credentials.js");
  const credentials = { sessdata: "fixture-account", bili_jct: "synthetic", dedeuserid: "12", expiresAt: 4e12 };
  credentialManager.setCredentials(credentials);
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === nav) return Response.json({ code: 0, data: { isLogin: true } });
    expect(pathname).toBe(search);
    return Response.json({ code: -352, message: "SESSDATA=synthetic-error-injection" });
  });
  vi.stubGlobal("fetch", fetchMock);
  const searchRequests = () => fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === search).length;
  for (let i = 0; i < 2; i++) {
    expect(await settle(searchBilibiliVideos("fixture"))).toMatchObject({
      name: "UpstreamRiskControlError", causeKind: "risk_352", apiCode: -352, endpointFamily: "search",
    });
  }
  expect(await settle(searchBilibiliVideos("fixture"))).toMatchObject({ causeKind: "cooldown" });
  expect(searchRequests()).toBe(4);
  credentialManager.setCredentials({ sessdata: "synthetic", bili_jct: "synthetic", dedeuserid: "12", expiresAt: 4e12 });
  expect(await settle(searchBilibiliVideos("fixture"))).toMatchObject({ causeKind: "risk_352" });
  expect(searchRequests()).toBe(6);
  credentialManager.clearCredentials();
  credentialManager.setCredentials(credentials);
  expect(await settle(searchBilibiliVideos("fixture"))).toMatchObject({ causeKind: "risk_352" });
  expect(searchRequests()).toBe(8);
});

it("does not trip on non-risk failures and expires an isolated risk failure after 60 seconds", async () => {
  const { UpstreamRiskGuard } = await import("../src/bilibili/upstream-risk.js");
  const { UpstreamRiskControlError, BilibiliAPIError, CommentsDisabledError, NetworkError, PaidVideoError } =
    await import("../src/utils/errors.js");
  let now = 0;
  const guard = new UpstreamRiskGuard(() => now);
  const fail = (error: Error) => guard.run("video", async () => { throw error; });
  const risk = new UpstreamRiskControlError("video", { kind: "risk_352" });
  const noRisk = [
    new BilibiliAPIError("Expired", "COOKIE_EXPIRED"),
    new BilibiliAPIError("Access denied", "ACCESS_DENIED"),
    new PaidVideoError(),
    new CommentsDisabledError("Disabled"),
    new NetworkError("Too many requests", undefined, undefined, 429),
    new NetworkError("Upstream unavailable", undefined, undefined, 503),
    new NetworkError("DNS failed"),
  ];
  expect(noRisk).toHaveLength(7);
  for (const error of noRisk) {
    await expect(fail(error)).rejects.toBe(error);
  }
  await expect(fail(risk)).rejects.toBe(risk);
  now += 60_001;
  await expect(fail(risk)).rejects.toBe(risk);
  await expect(guard.run("video", async () => [])).resolves.toEqual([]);
  await expect(fail(risk)).rejects.toBe(risk);
  await expect(fail(risk)).rejects.toBe(risk);
  const unexpectedNetwork = vi.fn(async () => "unexpected");
  await expect(guard.run("video", unexpectedNetwork)).rejects.toHaveProperty("causeKind", "cooldown");
  expect(unexpectedNetwork).not.toHaveBeenCalled();
});

it("clears an open family on hot reload of an isolated global config", async () => {
  const tempRoot = path.resolve(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tempRoot, "bili-risk-fixture-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  try {
    const { credentialManager } = await import("../src/utils/credentials.js");
    const { fetchWithoutWBI } = await import("../src/bilibili/http.js");
    const credential = { sessdata: "fixture-old", bili_jct: "fixture-csrf", dedeuserid: "10", expiresAt: 4e12 };
    credentialManager.saveToFile(credential);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 412 }));
    vi.stubGlobal("fetch", fetchMock);
    await settle(fetchWithoutWBI(search));
    await settle(fetchWithoutWBI(search));
    expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "cooldown" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    credentialManager.saveToFile({ ...credential, sessdata: "fixture-new" });
    expect(await settle(fetchWithoutWBI(search))).toMatchObject({ causeKind: "http_412" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    if (path.dirname(home) !== tempRoot) throw new Error("Unexpected fixture path");
    fs.rmSync(home, { recursive: true, force: true });
  }
});
