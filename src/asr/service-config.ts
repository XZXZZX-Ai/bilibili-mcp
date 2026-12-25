import { AsrError } from "../utils/errors.js";

export interface LocalService {
  kind: "service";
  endpoint: string;
  model: string;
  useKey: boolean;
  format: "verbose_json" | "json";
}

const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})(?:\/v1(?:\/audio\/transcriptions)?)?\/?$/;
const modelCredentialAssignment =
  /(?:^|[^a-z0-9])(?:(?:set-)?cookie|authorization|api[-_]?(?:key|token)|asr_service_key|sessdata|bili_jct|dedeuserid)["']?\s*[:=]/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function configuredSecrets(key?: string): string[] {
  const candidates = [
    key,
    process.env.BILIBILI_ASR_SERVICE_KEY,
    process.env.BILIBILI_SESSDATA,
    process.env.BILIBILI_BILI_JCT,
  ];
  const secrets: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (!secrets.includes(candidate)) secrets.push(candidate);
    if (trimmed !== candidate && !secrets.includes(trimmed)) secrets.push(trimmed);
  }
  return secrets;
}

export function exposesCredential(text: string, key?: string): boolean {
  const secrets = configuredSecrets(key);
  if (secrets.some((secret) => text.includes(secret))) return true;
  const dedeUserId = process.env.BILIBILI_DEDEUSERID?.trim();
  if (
    dedeUserId &&
    new RegExp(
      `(?:^|[^a-z0-9_])(?:bilibili_)?dedeuserid\\s*[:=]\\s*["']?${escapeRegExp(dedeUserId)}(?![a-z0-9_])`,
      "i",
    ).test(text)
  ) {
    return true;
  }
  return false;
}

export function parseService(input: unknown): LocalService | undefined {
  if (!input || typeof input !== "object" || !("kind" in input) || input.kind !== "service" ||
      Object.keys(input).length !== 5 ||
      !("endpoint" in input) || typeof input.endpoint !== "string" || input.endpoint.length > 80 ||
      !("useKey" in input) || typeof input.useKey !== "boolean" ||
      !("format" in input) || (input.format !== "verbose_json" && input.format !== "json") ||
      !("model" in input) || typeof input.model !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(input.model)) return;
  if (exposesCredential(input.model, process.env.BILIBILI_ASR_SERVICE_KEY) || modelCredentialAssignment.test(input.model)) return;
  const match = loopback.exec(input.endpoint);
  if (!match || Number(match[2]) > 65535) return;
  return {
    kind: "service", endpoint: "http://" + match[1] + ":" + match[2],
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
