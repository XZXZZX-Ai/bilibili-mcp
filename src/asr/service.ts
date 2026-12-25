import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { createAbortError, linkAbortSignal, throwIfAborted } from "../security/operation-context.js";
import { sanitizeRemoteText } from "../utils/bounded-text.js";
import { AsrError } from "../utils/errors.js";
import type { SubtitleBodyItem } from "../bilibili/types.js";
import { sanitizeContextualBiasingPrompt } from "./biasing.js";
import { collectAsrLimitations } from "./limitations.js";
import {
  ASR_TRANSCRIPTION_TIMEOUT_MS, MAX_ASR_AUDIO_BYTES, MAX_ASR_SEGMENTS, MAX_ASR_STDOUT_BYTES,
  MAX_ASR_TRANSCRIPT_CHARS,
} from "./limits.js";
import { exposesCredential, parseService, serviceKey, type LocalService } from "./service-config.js";

const SEGMENT_END_TOLERANCE_SECONDS = 2;

interface LoopbackTarget {
  readonly hostname: "127.0.0.1" | "::1";
  readonly family: 4 | 6;
}

class ConnectionRefusedError extends Error {
  constructor(readonly causeError: unknown) {
    super("Loopback connection refused.");
  }
}

function invalid(): never {
  throw new AsrError("ASR_OUTPUT_INVALID", "Invalid local service response.");
}

function isConnectionRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "ECONNREFUSED") return true;
  if ("errors" in error && Array.isArray(error.errors)) {
    return error.errors.some((item: unknown) => isConnectionRefused(item));
  }
  if ("cause" in error) return isConnectionRefused(error.cause);
  return false;
}

function resolveLoopbackTargets(endpoint: URL): readonly LoopbackTarget[] {
  if (endpoint.hostname === "127.0.0.1") {
    return [{ hostname: "127.0.0.1", family: 4 }];
  }
  if (endpoint.hostname === "[::1]") {
    return [{ hostname: "::1", family: 6 }];
  }
  if (endpoint.hostname === "localhost") {
    return [
      { hostname: "127.0.0.1", family: 4 },
      { hostname: "::1", family: 6 },
    ];
  }
  throw new AsrError("ASR_NOT_READY", "Invalid local service configuration.");
}

function parseResponse(body: Buffer, plain: boolean, duration: number, key?: string, probe = false) {
  if (!Number.isFinite(duration) || duration < 0) return invalid();
  let data: unknown;
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(body);
    data = plain ? { text: value } : JSON.parse(value);
  } catch {
    return invalid();
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || "error" in data) return invalid();
  const rawSegments: unknown = "segments" in data ? data.segments : undefined;
  const rows: unknown = rawSegments === undefined || rawSegments === null ? [] : rawSegments;
  if (!Array.isArray(rows) || rows.length > MAX_ASR_SEGMENTS) return invalid();
  const maxEnd = duration + SEGMENT_END_TOLERANCE_SECONDS;
  const segments: SubtitleBodyItem[] = [];
  let chars = 0;
  for (const rawItem of rows) {
    const item: unknown = rawItem;
    if (!item || typeof item !== "object" || !("start" in item) || !("end" in item) || !("text" in item)) return invalid();
    const { start, end, text } = item;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) ||
        start < (segments.at(-1)?.from ?? 0) || end <= start || end > maxEnd ||
        typeof text !== "string" || text.length > 10_000) return invalid();
    const content = sanitizeRemoteText(text).trim();
    chars += content.length;
    if (!content || chars > MAX_ASR_TRANSCRIPT_CHARS || exposesCredential(content, key)) return invalid();
    segments.push({ from: start, to: end, content });
  }
  if (segments.length) {
    if ("text" in data && typeof data.text === "string" && exposesCredential(sanitizeRemoteText(data.text), key)) {
      return invalid();
    }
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

async function sendAttempt(
  target: LoopbackTarget,
  port: number,
  audio: string | Buffer,
  length: number,
  header: Buffer,
  footer: Buffer,
  boundary: string,
  key: string | undefined,
  parentSignal: AbortSignal,
) {
  throwIfAborted(parentSignal);
  const attemptController = new AbortController();
  const detach = linkAbortSignal(parentSignal, attemptController);
  const { signal } = attemptController;
  const agent = new http.Agent({ keepAlive: false });
  let responded = false;
  let requestError: unknown;
  try {
    const request = http.request({
      agent,
      signal,
      method: "POST",
      path: "/v1/audio/transcriptions",
      hostname: target.hostname,
      family: target.family,
      port,
      headers: {
        "Content-Type": "multipart/form-data; boundary=" + boundary,
        "Content-Length": header.length + length + footer.length,
        ...(key && { authorization: "Bearer " + key }),
      },
    });
    const responsePromise = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once("response", (res) => {
        responded = true;
        resolve(res);
      });
      request.once("error", (err) => {
        requestError = err;
        reject(err);
      });
    });
    async function* parts() {
      yield header;
      if (Buffer.isBuffer(audio)) yield audio;
      else yield* fs.createReadStream(audio, { end: length - 1, signal });
      yield footer;
    }
    const receivePromise = responsePromise.then(receive);
    const uploadPromise = pipeline(parts(), request, { signal });
    receivePromise.catch(() => {});
    uploadPromise.catch(() => {});
    try {
      const [result] = await Promise.all([receivePromise, uploadPromise]);
      return result;
    } catch (error) {
      attemptController.abort();
      const [receiveOutcome] = await Promise.allSettled([receivePromise, uploadPromise]);
      if (!responded && !parentSignal.aborted && isConnectionRefused(requestError ?? error)) {
        throw new ConnectionRefusedError(requestError ?? error);
      }
      if (receiveOutcome.status === "rejected" && receiveOutcome.reason instanceof AsrError) {
        throw receiveOutcome.reason;
      }
      if (error instanceof AsrError) throw error;
      if (requestError !== undefined) throw requestError;
      throw error;
    }
  } finally {
    detach();
    attemptController.abort();
    agent.destroy();
  }
}

export async function transcribeService(
  input: LocalService, audio: string | Buffer, duration: number,
  options: { signal?: AbortSignal; timeoutMs?: number; biasingPrompt?: string } = {},
) {
  const service = parseService(input);
  if (!service) throw new AsrError("ASR_NOT_READY", "Invalid local service configuration.");
  const key = serviceKey(service);
  throwIfAborted(options.signal);
  const endpoint = new URL(service.endpoint);
  const targets = resolveLoopbackTargets(endpoint);
  const port = Number(endpoint.port || 80);
  const boundary = randomUUID();
  const probe = Buffer.isBuffer(audio);
  const ext = probe ? "wav" : "m4a";
  const sanitizedPrompt = !probe ? sanitizeContextualBiasingPrompt(options.biasingPrompt) : undefined;
  const safePrompt = sanitizedPrompt && !exposesCredential(sanitizedPrompt, key ?? process.env.BILIBILI_ASR_SERVICE_KEY)
    ? sanitizedPrompt
    : undefined;
  const headerFields = [
    "--" + boundary, 'Content-Disposition: form-data; name="model"', "", service.model,
    "--" + boundary, 'Content-Disposition: form-data; name="response_format"', "", service.format,
    ...(safePrompt
      ? ["--" + boundary, 'Content-Disposition: form-data; name="prompt"', "", safePrompt]
      : []),
    "--" + boundary, 'Content-Disposition: form-data; name="file"; filename="audio.' + ext + '"',
    "Content-Type: audio/" + (probe ? "wav" : "mp4"), "", "",
  ];
  const header = Buffer.from(headerFields.join("\r\n"));
  const footer = Buffer.from("\r\n--" + boundary + "--\r\n");
  const controller = new AbortController();
  const detach = linkAbortSignal(options.signal, controller);
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), Math.min(options.timeoutMs ?? ASR_TRANSCRIPTION_TIMEOUT_MS, ASR_TRANSCRIPTION_TIMEOUT_MS));
  try {
    const length = probe ? audio.length : fs.statSync(audio).size;
    if (!length || length > MAX_ASR_AUDIO_BYTES) throw new AsrError("ASR_LIMIT_EXCEEDED", "Invalid audio size.");
    let payload: { body: Buffer; plain: boolean } | undefined;
    for (let index = 0; index < targets.length; index++) {
      try {
        payload = await sendAttempt(
          targets[index],
          port,
          audio,
          length,
          header,
          footer,
          boundary,
          key,
          signal,
        );
        break;
      } catch (error) {
        const canFallback =
          index + 1 < targets.length &&
          error instanceof ConnectionRefusedError &&
          !signal.aborted;
        if (!canFallback) {
          throw error instanceof ConnectionRefusedError ? error.causeError : error;
        }
      }
    }
    if (!payload) throw new AsrError("ASR_TRANSCRIPTION_FAILED", "Local service unavailable.", true);
    const { timing, ...result } = parseResponse(payload.body, payload.plain, duration, key ?? process.env.BILIBILI_ASR_SERVICE_KEY, probe);
    const limitations = probe
      ? []
      : collectAsrLimitations(result.segments, undefined, {
          text: "text" in result ? result.text : undefined,
        });
    return {
      ...result,
      ...(limitations.length > 0 && { limitations }),
      asr: {
        provider: "local_service" as const,
        ownership: "user" as const,
        model: service.model,
        timing,
        ...(limitations.length > 0 && { limitations }),
      },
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
  }
}
