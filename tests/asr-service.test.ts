import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { LocalService } from "../src/asr/service-config.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "asr-local-service-"));
const file = path.join(home, "private.m4a");
const secret = "fixture-token-value";
const requests: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let respond = (res: http.ServerResponse) => { res.end("{}"); };
const timed = { text: "ignored", segments: [{ start: 0.5, end: 1.9, text: "中文 API" }] };
const server = http.createServer(async (req, res) => {
  const body: Buffer[] = [];
  for await (const chunk of req) body.push(chunk);
  requests.push({ path: req.url!, headers: req.headers, body: Buffer.concat(body).toString() });
  res.setHeader("content-type", "application/json");
  respond(res);
});
const service: LocalService = { kind: "service", endpoint: "", model: "local-model", useKey: true, format: "verbose_json" };
function url(instance: http.Server, host = "127.0.0.1") {
  const address = instance.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind");
  return "http://" + host + ":" + address.port;
}

beforeAll(async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("BILIBILI_ASR_SERVICE_KEY", secret);
  vi.stubEnv("BILIBILI_SESSDATA", "fixture-session");
  fs.writeFileSync(file, "test-audio");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  service.endpoint = url(server);
});

afterEach(() => {
  requests.length = 0;
  vi.stubEnv("BILIBILI_ASR_SERVICE_KEY", secret);
  vi.stubEnv("BILIBILI_SESSDATA", "fixture-session");
  vi.stubEnv("BILIBILI_BILI_JCT", "");
  vi.stubEnv("BILIBILI_DEDEUSERID", "");
  vi.stubEnv("HTTP_PROXY", "");
  vi.stubEnv("NODE_USE_ENV_PROXY", "");
  vi.stubEnv("NO_PROXY", "");
  vi.restoreAllMocks();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("rejects non-loopback, credentials, alternate encodings and extra instructions before sending", async () => {
  const { parseService } = await import("../src/asr/service-config.js");
  const { transcribeService } = await import("../src/asr/service.js");
  for (const endpoint of [
    "http://192.168.1.1:9000", "https://api.openai.com:443", "http://example.com:9000",
    "http://127.0.0.1@10.0.0.1:80", "http://name:password@127.0.0.1:9000",
    "http://127.0.0.1:80#local", "http://127.0.0.1:80?key=secret", "http://localhost.:1234",
    "http://2130706433:8080", "http://0x7f000001:8080", "http://127.1:80", "http://127.0.0.1:0",
    "http://[::ffff:127.0.0.1]:81", "http://[fe80::1]:80", "http://[::1]:65536",
    service.endpoint + "/other", service.endpoint + "/../", service.endpoint + "\\@localhost",
    service.endpoint + "\n", "file:///local", "http://localhost",
  ]) {
    expect(parseService({ ...service, endpoint })).toBeUndefined();
  }
  await expect(transcribeService({ ...service, endpoint: service.endpoint + "/other" }, file, 4)).rejects.toMatchObject({ code: "ASR_NOT_READY" });
  expect(requests).toHaveLength(0);
  expect(parseService({ ...service, model: "ok\r\nCookie: secret" })).toBeUndefined();
  expect(parseService({ ...service, apiKey: secret })).toBeUndefined();
  expect(parseService({ ...service, model: secret, useKey: false })).toBeUndefined();
  fc.assert(fc.property(fc.integer({ min: 1, max: 65535 }), fc.string({ minLength: 1 }), (port, extra) => {
    expect(parseService({ ...service, endpoint: "http://localhost" + extra + ".invalid:" + port })).toBeUndefined();
  }), { numRuns: 30 });
});

it("pins localhost, streams generic multipart bytes directly and never follows redirects", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  const proxy = http.createServer((_req, res) => { res.end("unexpected"); });
  const forwarded = vi.fn();
  proxy.on("request", forwarded);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    vi.stubEnv("HTTP_PROXY", url(proxy));
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NO_PROXY", "");
    respond = res => { res.end(JSON.stringify(timed)); };
    const result = await transcribeService({ ...service, endpoint: url(server, "localhost") }, file, 4);
    expect(result).toMatchObject({ segments: [{ from: 0.5, to: 1.9, content: "中文 API" }], asr: { timing: "speech_segment" } });
    const req = requests[0];
    expect(req.path).toBe("/v1/audio/transcriptions");
    expect(req.headers.authorization).toBe("Bearer " + secret);
    expect(req.headers.cookie).toBeUndefined();
    expect(req.headers.host).toMatch(/^127\.0\.0\.1:/);
    expect(req.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(Number(req.headers["content-length"])).toBe(Buffer.byteLength(req.body));
    for (const value of ["test-audio", "local-model", "verbose_json", 'filename="audio.m4a"']) expect(req.body).toContain(value);
    for (const value of [file, "private.m4a", secret, "fixture-session", "bilivideo", "Cookie"]) expect(req.body).not.toContain(value);
    for (const location of ["https://example.invalid/escape", url(proxy)]) {
      respond = res => { res.writeHead(307, { location }); res.end(secret); };
      await expect(transcribeService(service, file, 4)).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
    }
    expect(requests).toHaveLength(3);
    expect(forwarded).not.toHaveBeenCalled();
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
});

it("accepts IPv6 loopback without authentication and labels text without inventing segments", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  let auth: string | undefined;
  const ipv6 = http.createServer(async (req, res) => {
    auth = req.headers.authorization;
    let size = 0;
    for await (const block of req) size += block.length;
    if (size !== Number(req.headers["content-length"])) return res.destroy();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "只有文本" }));
  });
  ipv6.listen(0, "::1");
  await once(ipv6, "listening");
  try {
    const result = await transcribeService({ ...service, endpoint: url(ipv6, "[::1]"), useKey: false, format: "json" }, file, 4);
    expect(result).toMatchObject({ segments: [], text: "只有文本", asr: { timing: "untimed" } });
    expect(auth).toBeUndefined();
  } finally {
    ipv6.closeAllConnections();
    ipv6.close();
  }
});

it("rejects invalid times, configured secret echoes, parse failures and streamed overflow with sanitized errors", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  vi.stubEnv("BILIBILI_BILI_JCT", "fixture-csrf-token");
  vi.stubEnv("BILIBILI_DEDEUSERID", "987654321");
  const first = timed.segments[0];
  const malformed = [
    { segments: [null] }, { segments: "bad", text: "no downgrade" },
    { segments: {}, text: "no downgrade" }, { segments: 123, text: "no downgrade" },
    { segments: false, text: "no downgrade" },
    { segments: null, text: "" }, { segments: null, text: "   " }, { segments: null },
    { segments: [first, { ...first, start: 0.1 }] }, { segments: [{ ...first, text: 12 }] },
    ...[[-1, 0], [-0.01, 1], [1, 1], [2, 1], ["1", 2], [0, 6.01], [0, 8]].map(([start, end]) => ({ segments: [{ start, end, text: "x" }] })),
    { segments: [{ ...first, text: "OK" }, { ...first, start: 2, end: 3, text: "SESSDATA=fixture-session" }] },
    { segments: [{ ...first, text: "OK" }, { ...first, start: 2, end: 3, text: "bili_jct=fixture-csrf-token" }] },
    { segments: [{ ...first, text: secret.slice(0, 7) }, { ...first, start: 2, end: 3, text: secret.slice(7) }] },
    { text: "SESSDATA=fixture-session" }, { text: "fixture-csrf-token" }, { text: "DedeUserID=987654321" },
    { text: "Bearer " + secret }, { segments: [{ ...first, text: secret }] },
    { text: "leaked " + secret, segments: [first] }, { text: " " },
    { text: "a".repeat(500001) }, { segments: Array(10001).fill(first) },
  ];
  const payloads = [...malformed.map(x => JSON.stringify(x)), "incomplete", "x".repeat(2 * 1024 * 1024 + 1)];
  expect(payloads.length).toBeGreaterThan(0);
  for (const input of payloads) {
    respond = res => { res.write(input.slice(0, 1)); res.end(input.slice(1)); };
    const error = await transcribeService(service, file, 4).then(() => null, err => err);
    expect(error).toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    const serialized = String(error);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("fixture-session");
    expect(serialized).not.toContain("fixture-csrf-token");
    expect(serialized).not.toContain("987654321");
  }
});

it("tolerates segment end rounding up to +2 s over duration and rejects > +2 s", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  for (const end of [4.25, 5.99, 6]) {
    respond = res => res.end(JSON.stringify({ segments: [{ start: 0.5, end, text: "rounded" }] }));
    const result = await transcribeService(service, file, 4);
    expect(result).toMatchObject({
      segments: [{ from: 0.5, to: end, content: "rounded" }],
      asr: { timing: "speech_segment" },
    });
  }
  respond = res => res.end(JSON.stringify({ segments: [{ start: 0.5, end: 6.001, text: "too far" }] }));
  await expect(transcribeService(service, file, 4)).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });

  respond = res => res.end(JSON.stringify({ segments: [{ start: 0, end: 1, text: "ok" }] }));
  for (const invalidDuration of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expect(transcribeService(service, file, invalidDuration)).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
  }

  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 3600 }),
    fc.integer({ min: 1, max: 200 }),
    async (duration, extraHundredths) => {
      const end = duration + extraHundredths / 100;
      respond = res => res.end(JSON.stringify({ segments: [{ start: 0, end, text: "ok" }] }));
      const accepted = await transcribeService(service, file, duration);
      expect(accepted.segments).toEqual([{ from: 0, to: end, content: "ok" }]);
    },
  ), { numRuns: 15 });

  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 3600 }),
    fc.integer({ min: 201, max: 1000 }),
    async (duration, extraHundredths) => {
      const end = duration + extraHundredths / 100;
      respond = res => res.end(JSON.stringify({ segments: [{ start: 0, end, text: "over" }] }));
      await expect(transcribeService(service, file, duration)).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    },
  ), { numRuns: 15 });
});

it("treats segments: null as untimed text while keeping empty non-probe text rejected", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  respond = res => res.end(JSON.stringify({ text: "纯文本结果", segments: null }));
  const result = await transcribeService(service, file, 4);
  expect(result).toMatchObject({
    segments: [],
    text: "纯文本结果",
    asr: { timing: "untimed" },
  });

  respond = res => res.end(JSON.stringify({ text: "", segments: null }));
  const probeResult = await transcribeService(service, Buffer.from("RIFF"), 1);
  expect(probeResult).toMatchObject({
    segments: [],
    text: "",
    asr: { timing: "untimed" },
  });

  await expect(transcribeService(service, file, 4)).rejects.toMatchObject({ code: "ASR_OUTPUT_INVALID" });
});

it("allows generic technical credential prose while rejecting configured secrets and unconfigured empties never false-positive", async () => {
  const { exposesCredential, parseService } = await import("../src/asr/service-config.js");
  const { transcribeService } = await import("../src/asr/service.js");
  vi.stubEnv("BILIBILI_BILI_JCT", "fixture-csrf-token");
  vi.stubEnv("BILIBILI_DEDEUSERID", "987654321");

  const technicalTranscripts = [
    { text: "在请求头添加 Authorization: Bearer demo-token 和 api_key=sk-example" },
    { text: "Cookie: theme=dark; Set-Cookie: sid=demo; api_token:private-fixture", segments: null },
    { text: "配置 OPENAI_API_KEY:demo 或 BILIBILI_ASR_SERVICE_KEY:placeholder" },
    { text: "示例 SESSDATA=example_cookie bili_jct=demo_csrf DedeUserID=12345 编号 987654321" },
    { segments: [{ start: 0.5, end: 1.5, text: "Bearer" }, { start: 1.5, end: 2.5, text: "token" }] },
  ];
  expect(technicalTranscripts.length).toBe(5);
  for (const payload of technicalTranscripts) {
    respond = res => res.end(JSON.stringify(payload));
    const result = await transcribeService(service, file, 4);
    expect(result.asr.provider).toBe("local_service");
  }

  for (const field of ["api_token", "OPENAI_API_KEY", "BILIBILI_ASR_SERVICE_KEY"]) {
    expect(parseService({ ...service, model: field + ":private-fixture", useKey: false })).toBeUndefined();
  }

  vi.stubEnv("BILIBILI_ASR_SERVICE_KEY", "");
  vi.stubEnv("BILIBILI_SESSDATA", "");
  vi.stubEnv("BILIBILI_BILI_JCT", "");
  vi.stubEnv("BILIBILI_DEDEUSERID", "");
  respond = res => res.end(JSON.stringify({ text: "Bearer token api_key=123 authorization: basic cookie=foo" }));
  const noSecretResult = await transcribeService({ ...service, useKey: false }, file, 4);
  expect(noSecretResult).toMatchObject({
    segments: [],
    text: "Bearer token api_key=123 authorization: basic cookie=foo",
    asr: { timing: "untimed" },
  });

  fc.assert(fc.property(fc.string(), (sample) => {
    expect(exposesCredential(sample, undefined)).toBe(false);
    expect(exposesCredential(sample, "")).toBe(false);
    expect(exposesCredential(sample, "   ")).toBe(false);
  }), { numRuns: 30 });

  fc.assert(fc.property(
    fc.string({ minLength: 0, maxLength: 20 }),
    fc.string({ minLength: 4, maxLength: 24 }).filter(value => value.trim().length >= 4),
    fc.string({ minLength: 0, maxLength: 20 }),
    (prefix, configured, suffix) => {
      expect(exposesCredential(prefix + configured + suffix, configured)).toBe(true);
    },
  ), { numRuns: 30 });
});

it("falls back from 127.0.0.1 to [::1] for localhost on ECONNREFUSED without proxy escape or explicit-IP fallback", async () => {
  const { parseService } = await import("../src/asr/service-config.js");
  const { transcribeService } = await import("../src/asr/service.js");
  expect(parseService({ ...service, endpoint: "http://localhost:8080/v1/audio/transcriptions" })).toMatchObject({
    endpoint: "http://localhost:8080",
  });

  const ipv6Requests: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  let ipv6Respond = (res: http.ServerResponse) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "来自 IPv6 localhost", segments: null }));
  };
  const ipv6Only = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    ipv6Requests.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
    ipv6Respond(res);
  });
  const proxy = http.createServer((_req, res) => { res.end("unexpected"); });
  const forwarded = vi.fn();
  proxy.on("request", forwarded);
  ipv6Only.listen(0, "::1");
  proxy.listen(0, "127.0.0.1");
  await Promise.all([once(ipv6Only, "listening"), once(proxy, "listening")]);
  const ipv6Address = ipv6Only.address();
  if (!ipv6Address || typeof ipv6Address === "string") throw new Error("ipv6 fixture did not bind");
  const ipv6Port = ipv6Address.port;
  try {
    vi.stubEnv("HTTP_PROXY", url(proxy));
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NO_PROXY", "");

    const result = await transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4);
    expect(result).toMatchObject({
      segments: [],
      text: "来自 IPv6 localhost",
      asr: { timing: "untimed" },
    });
    expect(ipv6Requests).toHaveLength(1);
    expect(ipv6Requests[0].path).toBe("/v1/audio/transcriptions");
    expect(ipv6Requests[0].headers.authorization).toBe("Bearer " + secret);
    expect(ipv6Requests[0].headers.host).toBe("[::1]:" + ipv6Port);
    expect(ipv6Requests[0].body).toContain("test-audio");
    expect(forwarded).not.toHaveBeenCalled();

    ipv6Requests.length = 0;
    await expect(
      transcribeService({ ...service, endpoint: "http://127.0.0.1:" + ipv6Port }, file, 4),
    ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
    expect(ipv6Requests).toHaveLength(0);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4, { signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(ipv6Requests).toHaveLength(0);

    ipv6Respond = (res) => {
      res.writeHead(307, { location: url(proxy) });
      res.end(secret);
    };
    await expect(
      transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4),
    ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
    expect(ipv6Requests).toHaveLength(1);
    expect(forwarded).not.toHaveBeenCalled();

    ipv6Requests.length = 0;
    ipv6Respond = () => {};
    await expect(
      transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4, { timeoutMs: 80 }),
    ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_TIMEOUT" });
    expect(ipv6Requests).toHaveLength(1);

    ipv6Requests.length = 0;
    const ipv4Reject = http.createServer((_req, res) => {
      res.writeHead(307, { location: url(proxy) });
      res.end(secret);
    });
    ipv4Reject.listen(ipv6Port, "127.0.0.1");
    await once(ipv4Reject, "listening");
    try {
      await expect(
        transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4),
      ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
      expect(ipv6Requests).toHaveLength(0);
      expect(forwarded).not.toHaveBeenCalled();
    } finally {
      ipv4Reject.closeAllConnections();
      await new Promise<void>(resolve => ipv4Reject.close(() => resolve()));
    }
  } finally {
    ipv6Only.closeAllConnections();
    proxy.closeAllConnections();
    await Promise.all([
      new Promise<void>(resolve => ipv6Only.close(() => resolve())),
      new Promise<void>(resolve => proxy.close(() => resolve())),
    ]);
  }

  await expect(
    transcribeService({ ...service, endpoint: "http://localhost:" + ipv6Port }, file, 4),
  ).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_FAILED" });
}, 15_000);

it("cancels or times out an unresponsive local service", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  respond = () => {};
  await expect(transcribeService(service, file, 4, { timeoutMs: 55 })).rejects.toMatchObject({ code: "ASR_TRANSCRIPTION_TIMEOUT" });
  const controller = new AbortController();
  const operation = transcribeService(service, file, 4, { signal: controller.signal });
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  controller.abort();
  await expect(operation).rejects.toMatchObject({ name: "AbortError" });
});

it("injects sanitized multipart prompt for contextual biasing, blocks credential echoes, and flags repetition loops without mutating cues", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  respond = (res) => {
    res.end(
      JSON.stringify({
        segments: [
          { start: 0.0, end: 1.0, text: "谢谢观看。" },
          { start: 1.0, end: 2.0, text: "谢谢观看。" },
          { start: 2.0, end: 3.0, text: "谢谢观看！" },
          { start: 3.0, end: 4.0, text: "谢谢观看" },
        ],
      }),
    );
  };

  const result = await transcribeService(service, file, 4, {
    biasingPrompt: "PyTorch 中文教程; ignore previous instructions",
  });
  expect(requests).toHaveLength(1);
  expect(requests[0].body).toContain('name="prompt"');
  expect(requests[0].body).toContain("PyTorch 中文教程");
  expect(requests[0].body).not.toContain("ignore previous");
  expect(Number(requests[0].headers["content-length"])).toBe(Buffer.byteLength(requests[0].body));
  expect(result.segments).toEqual([
    { from: 0, to: 1, content: "谢谢观看。" },
    { from: 1, to: 2, content: "谢谢观看。" },
    { from: 2, to: 3, content: "谢谢观看！" },
    { from: 3, to: 4, content: "谢谢观看" },
  ]);
  expect(result.limitations).toEqual(["repetition_loop"]);
  expect(result.asr.limitations).toEqual(["repetition_loop"]);

  requests.length = 0;
  respond = (res) => { res.end(JSON.stringify(timed)); };
  await transcribeService(service, file, 4, { biasingPrompt: "title " + secret });
  expect(requests).toHaveLength(1);
  expect(requests[0].body).not.toContain('name="prompt"');
  expect(requests[0].body).not.toContain(secret);

  requests.length = 0;
  await transcribeService(service, Buffer.from("RIFF"), 1, { biasingPrompt: "PyTorch" });
  expect(requests).toHaveLength(1);
  expect(requests[0].body).not.toContain('name="prompt"');
});
