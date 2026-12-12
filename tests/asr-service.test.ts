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

it("rejects invalid times, key echoes, parse failures and streamed overflow with sanitized errors", async () => {
  const { transcribeService } = await import("../src/asr/service.js");
  const first = timed.segments[0];
  const malformed = [
    { segments: [null] }, { segments: "bad", text: "no downgrade" },
    { segments: [first, { ...first, start: 0.1 }] }, { segments: [{ ...first, text: 12 }] },
    ...[[-1, 0], [1, 1], [2, 1], ["1", 2], [0, 8]].map(([start, end]) => ({ segments: [{ start, end, text: "x" }] })),
    { segments: [{ ...first, text: "OK" }, { ...first, start: 2, end: 3, text: "SESSDATA=fixture" }] },
    { segments: [{ ...first, text: "OK" }, { ...first, start: 2, end: 3, text: "Bearer value" }] },
    { segments: [{ ...first, text: "Bearer" }, { ...first, start: 2, end: 3, text: "value" }] },
    { text: "SESSDATA=fixture" }, { text: "Cookie: private=1" }, { segments: [{ ...first, text: "Authorization: value" }] },
    { text: "Bearer " + secret }, { segments: [{ ...first, text: secret }] }, { text: " " },
    { text: "a".repeat(500001) }, { segments: Array(10001).fill(first) },
  ];
  for (const input of [...malformed.map(x => JSON.stringify(x)), "incomplete", "x".repeat(2 * 1024 * 1024 + 1)]) {
    respond = res => { res.write(input.slice(0, 1)); res.end(input.slice(1)); };
    const error = await transcribeService(service, file, 4).then(() => null, err => err);
    expect(error).toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    expect(String(error)).not.toContain(secret);
  }
});

it.each(["api_token", "OPENAI_API_KEY", "BILIBILI_ASR_SERVICE_KEY"])(
  "rejects credential assignments in service text and configuration (%s)", async field => {
    const { parseService } = await import("../src/asr/service-config.js");
    const { transcribeService } = await import("../src/asr/service.js");
    const assignment = field + ":private-fixture";
    respond = res => res.end(JSON.stringify({ text: assignment }));
    const error = await transcribeService(service, file, 4).then(() => null, err => err);
    expect.soft(error).toMatchObject({ code: "ASR_OUTPUT_INVALID" });
    expect(parseService({ ...service, model: assignment, useKey: false })).toBeUndefined();
  },
);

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
