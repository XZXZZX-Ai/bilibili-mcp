import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { createAbortError, linkAbortSignal, throwIfAborted } from "../security/operation-context.js";
import { sanitizeRemoteText } from "../utils/bounded-text.js";
import { AsrError } from "../utils/errors.js";
import type { SubtitleBodyItem } from "../bilibili/types.js";
import {
  ASR_TRANSCRIPTION_TIMEOUT_MS, MAX_ASR_AUDIO_BYTES, MAX_ASR_SEGMENTS, MAX_ASR_STDOUT_BYTES,
  MAX_ASR_TRANSCRIPT_CHARS,
} from "./limits.js";
import { parseService, serviceKey, type LocalService } from "./service-config.js";

function invalid(): never {
  throw new AsrError("ASR_OUTPUT_INVALID", "Invalid local service response.");
}

function exposesCredential(text: string, key?: string) {
  return (key && text.includes(key)) ||
    /\b(?:(?:set-)?cookie|authorization|(?:x[-_])?api[-_]?key|(?:BILIBILI_)?(?:sessdata|bili_jct|dedeuserid))["']?\s*[:=]|\bbearer\s+\S+/i.test(text);
}

function parseResponse(body: Buffer, plain: boolean, duration: number, key?: string, probe = false) {
  let data: unknown;
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(body);
    data = plain ? { text: value } : JSON.parse(value);
  } catch {
    return invalid();
  }
  if (!data || typeof data !== "object" || "error" in data) return invalid();
  const rows: unknown = "segments" in data ? data.segments : [];
  if (!Array.isArray(rows) || rows.length > MAX_ASR_SEGMENTS) return invalid();
  const segments: SubtitleBodyItem[] = [];
  let chars = 0;
  for (const item of rows as unknown[]) {
    if (!item || typeof item !== "object" || !("start" in item) || !("end" in item) || !("text" in item)) return invalid();
    const { start, end, text } = item;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) ||
        start < (segments.at(-1)?.from ?? 0) || end <= start || end > duration ||
        typeof text !== "string" || text.length > 10_000) return invalid();
    const content = sanitizeRemoteText(text).trim();
    chars += content.length;
    if (!content || chars > MAX_ASR_TRANSCRIPT_CHARS || exposesCredential(content, key)) return invalid();
    segments.push({ from: start, to: end, content });
  }
  if (segments.length) {
    const parts = segments.map(item => item.content);
    if (exposesCredential(parts.join(""), key) || exposesCredential(parts.join("\n"), key)) return invalid();
    return { segments, timing: "speech_segment" as const };
  }
  if (!("text" in data) || typeof data.text !== "string" || data.text.length > MAX_ASR_TRANSCRIPT_CHARS) return invalid();
  const text = sanitizeRemoteText(data.text).trim();
  if ((!probe && !text) || exposesCredential(text, key)) return invalid();
  return { segments, text, timing: "untimed" as const };
}

async function receive(response: http.IncomingMessage) {
  if (response.statusCode !== 200) throw new AsrError("ASR_TRANSCRIPTION_FAILED", "Local service rejected request.");
  const mime = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if ((mime !== "application/json" && mime !== "text/plain") ||
      Number(response.headers["content-length"]) > MAX_ASR_STDOUT_BYTES) return invalid();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_ASR_STDOUT_BYTES) return invalid();
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks), plain: mime === "text/plain" };
}

export async function transcribeService(
  input: LocalService, audio: string | Buffer, duration: number,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const service = parseService(input);
  if (!service) throw new AsrError("ASR_NOT_READY", "Invalid local service configuration.");
  const key = serviceKey(service);
  throwIfAborted(options.signal);
  const endpoint = new URL(service.endpoint);
  const ipv6 = endpoint.hostname === "[::1]";
  const boundary = randomUUID();
  const probe = Buffer.isBuffer(audio);
  const ext = probe ? "wav" : "m4a";
  const header = Buffer.from([
    "--" + boundary, 'Content-Disposition: form-data; name="model"', "", service.model,
    "--" + boundary, 'Content-Disposition: form-data; name="response_format"', "", service.format,
    "--" + boundary, 'Content-Disposition: form-data; name="file"; filename="audio.' + ext + '"',
    "Content-Type: audio/" + (probe ? "wav" : "mp4"), "", "",
  ].join("\r\n"));
  const footer = Buffer.from("\r\n--" + boundary + "--\r\n");
  const controller = new AbortController();
  const detach = linkAbortSignal(options.signal, controller);
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), Math.min(options.timeoutMs ?? ASR_TRANSCRIPTION_TIMEOUT_MS, ASR_TRANSCRIPTION_TIMEOUT_MS));
  const agent = new http.Agent({ keepAlive: false });
  try {
    const length = probe ? audio.length : fs.statSync(audio).size;
    if (!length || length > MAX_ASR_AUDIO_BYTES) throw new AsrError("ASR_LIMIT_EXCEEDED", "Invalid audio size.");
    const request = http.request({
      agent, signal, method: "POST", path: "/v1/audio/transcriptions",
      hostname: ipv6 ? "::1" : "127.0.0.1", family: ipv6 ? 6 : 4, port: Number(endpoint.port || 80),
      headers: {
        "Content-Type": "multipart/form-data; boundary=" + boundary,
        "Content-Length": header.length + length + footer.length,
        ...(key && { authorization: "Bearer " + key }),
      },
    });
    const response = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once("response", resolve);
      request.once("error", reject);
    });
    async function* parts() {
      yield header;
      if (Buffer.isBuffer(audio)) yield audio;
      else yield* fs.createReadStream(audio, { end: length - 1, signal });
      yield footer;
    }
    const [{ body, plain }] = await Promise.all([response.then(receive), pipeline(parts(), request, { signal })]);
    const { timing, ...result } = parseResponse(body, plain, duration, key ?? process.env.BILIBILI_ASR_SERVICE_KEY, probe);
    return {
      ...result,
      asr: { provider: "local_service" as const, ownership: "user" as const, model: service.model, timing },
    };
  } catch (error) {
    if (options.signal?.aborted) throw createAbortError();
    if (signal.aborted) throw new AsrError("ASR_TRANSCRIPTION_TIMEOUT", "Local service timeout.", true);
    if (error instanceof AsrError) throw error;
    throw new AsrError("ASR_TRANSCRIPTION_FAILED", "Local service unavailable.", true);
  } finally {
    clearTimeout(timeout);
    detach();
    controller.abort();
    agent.destroy();
  }
}
