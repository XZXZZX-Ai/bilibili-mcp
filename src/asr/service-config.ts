import { AsrError } from "../utils/errors.js";

export interface LocalService {
  kind: "service";
  endpoint: string;
  model: string;
  useKey: boolean;
  format: "verbose_json" | "json";
}

const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})(?:\/v1(?:\/audio\/transcriptions)?)?\/?$/;

export function exposesCredential(text: string, key?: string) {
  return (key && text.includes(key)) ||
    /(?:^|[^a-z0-9])(?:(?:set-)?cookie|authorization|api[-_]?(?:key|token)|asr_service_key|sessdata|bili_jct|dedeuserid)["']?\s*[:=]|\bbearer\s+\S+/i.test(text);
}

export function parseService(input: unknown): LocalService | undefined {
  if (!input || typeof input !== "object" || !("kind" in input) || input.kind !== "service" ||
      Object.keys(input).length !== 5 ||
      !("endpoint" in input) || typeof input.endpoint !== "string" || input.endpoint.length > 80 ||
      !("useKey" in input) || typeof input.useKey !== "boolean" ||
      !("format" in input) || (input.format !== "verbose_json" && input.format !== "json") ||
      !("model" in input) || typeof input.model !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(input.model)) return;
  if (exposesCredential(input.model, process.env.BILIBILI_ASR_SERVICE_KEY)) return;
  const match = loopback.exec(input.endpoint);
  if (!match || Number(match[2]) > 65535) return;
  const host = match[1] === "localhost" ? "127.0.0.1" : match[1];
  return {
    kind: "service", endpoint: "http://" + host + ":" + match[2],
    model: input.model, useKey: input.useKey, format: input.format,
  };
}

export function serviceKey(service: LocalService) {
  if (!service.useKey) return;
  const key = process.env.BILIBILI_ASR_SERVICE_KEY;
  if (!key || !/^[\x21-\x7e]{1,512}$/.test(key) || service.model.includes(key)) {
    throw new AsrError("ASR_NOT_READY", "Check the local service credential in setup --asr.");
  }
  return key;
}
