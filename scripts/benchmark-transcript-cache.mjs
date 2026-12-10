import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const samples = Number(process.argv[2] ?? 8);
assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 32);
const tempRoot = path.resolve(os.tmpdir());
const isolatedDir = mkdtempSync(path.join(tempRoot, "bilibili-mcp-cache-bench-"));
const cwd = process.cwd();
const calls = [];
const bvid = "BV1T6PQzQErF";
const api = "https://api.bilibili.com";
const captions = "https://aisubtitle.hdslb.com/fixture.json";
const body = Array.from({ length: 2_000 }, (_, index) => ({
  from: index * 2,
  to: index * 2 + 1,
  content: index % 11 === 0 ? "needle in cue " + index : "fixture cue " + index,
}));
const fixtures = new Map([
  [api + "/x/web-interface/nav", { code: 0, data: { wbi_img: {
    img_url: "https://fixture.test/" + "a".repeat(32) + ".png",
    sub_url: "https://fixture.test/" + "b".repeat(32) + ".png",
  } } }],
  [api + "/x/frontend/finger/spi", { code: 0, data: { b_3: "fixture-3", b_4: "fixture-4" } }],
  [api + "/x/web-interface/wbi/view", { code: 0, data: {
    title: "Offline transcript fixture", aid: 1, cid: 1, duration: 4_000,
  } }],
  [api + "/x/player/wbi/v2", { code: 0, data: { subtitle: { subtitles: [
    { id: 1, lan: "en", lan_doc: "English", subtitle_url: captions },
  ] } } }],
  [captions, { body }],
].map(([url, data]) => [url, JSON.stringify(data)]));

function median(sorted) {
  const middle = sorted.length / 2;
  return (sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^BILIBILI_/i.test(name)) delete process.env[name];
  }
  process.env.HOME = isolatedDir;
  process.env.USERPROFILE = isolatedDir;
  process.chdir(isolatedDir);
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    const id = url.origin + url.pathname;
    assert(fixtures.has(id), "Unexpected request in offline fixture");
    calls.push({ id, time: performance.now() });
    return new Response(fixtures.get(id), { headers: { "content-type": "application/json" } });
  };

  const { config } = await import("../dist/config.js");
  const { sessionTranscriptCache } = await import("../dist/bilibili/session-transcript-cache.js");
  const { getVideoTranscriptData } = await import("../dist/bilibili/subtitle.js");
  const expectedMissCalls = [api + "/x/web-interface/wbi/view", api + "/x/player/wbi/v2", captions];
  const timings = [];
  const modes = [
    ["range", undefined],
    ["search", { query: "needle", max_matches: 10, context_segments: 1 }],
  ];

  for (const [mode, options] of modes) {
    const run = () => getVideoTranscriptData(bvid, "en", false, undefined, true, 1_001, 2_001, options);
    const expected = await run();
    assert.equal(expected.data_source, "subtitle");
    assert(expected.transcript.includes("needle"));
    if (options) {
      assert.equal(expected.total_matches, 45);
      assert.equal(expected.matches.length, 10);
    } else {
      assert.equal(expected.transcript.split("\n").length, 501);
    }

    const measure = async (cache) => {
      calls.length = 0;
      const start = performance.now();
      const actual = await run();
      const latencyMs = performance.now() - start;
      assert.deepEqual(actual, expected);
      assert.deepEqual(calls.map(({ id }) => id), cache === "miss" ? expectedMissCalls : []);
      return {
        mode,
        cache,
        latencyMs,
        requests: calls.length,
        requestSpanMs: calls.length === 0 ? 0 : calls.at(-1).time - calls[0].time,
      };
    };

    for (let round = 0; round < samples; round++) {
      sessionTranscriptCache.clear();
      if (round % 2 === 0) {
        timings.push(await measure("miss"), await measure("hit"));
      } else {
        await run();
        timings.push(await measure("hit"));
        sessionTranscriptCache.clear();
        timings.push(await measure("miss"));
      }
    }
  }

  const summary = modes.flatMap(([mode]) => ["miss", "hit"].map((cache) => {
    const runs = timings.filter((row) => row.mode === mode && row.cache === cache);
    assert.equal(runs.length, samples);
    const sorted = runs.map(({ latencyMs }) => latencyMs).sort((a, b) => a - b);
    const spans = runs.map(({ requestSpanMs }) => requestSpanMs).sort((a, b) => a - b);
    return {
      mode, cache, samples,
      medianMs: median(sorted), minMs: sorted[0], maxMs: sorted.at(-1),
      requestsPerCall: runs[0].requests,
      medianRequestSpanMs: median(spans),
    };
  }));

  console.log(JSON.stringify({
    node: process.version, platform: process.platform, fixtureSegments: body.length,
    rateLimitMs: config.rateLimitMs, timeoutMs: config.requestTimeoutMs, failures: 0,
    summary, timings,
  }, null, 2));
} finally {
  process.chdir(cwd);
  assert.equal(path.dirname(isolatedDir), tempRoot);
  rmSync(isolatedDir, { recursive: true, force: true });
}
