import { createHash } from "node:crypto";
import type { ChapterInfo } from "../bilibili/types.js";
import type { AsrBiasingCapability } from "./provider.js";
import type { RecognitionRange } from "./whisper.js";

export const MAX_CONTEXTUAL_BIAS_CHARS = 100;

export interface ContextualBiasingSource {
  readonly videoTitle?: string;
  readonly partTitle?: string;
  readonly chapters?: readonly ChapterInfo[];
  readonly range?: RecognitionRange;
}

const URL_PATTERN = /\b(?:https?:\/\/|b23\.tv\/|www\.)\S+/gi;
const CREDENTIAL_ASSIGNMENT_PATTERN =
  /(?:^|[\s"'(\[{])(?:sessdata|bili_jct|dedeuserid|set-cookie|cookie|authorization|api[-_]?key|api[-_]?token|access[-_]?token|secret[-_]?key|asr_service_key|openai_api_key|password|passwd)\s*[:=]\s*\S+/gi;
const BEARER_PATTERN = /\bbearer\s+\S+/gi;
const SPECIAL_TOKEN_PATTERN = /<\|[^|<>]{0,80}\|>/g;
const ROLE_XML_TAG_PATTERN =
  /<\s*\/?\s*(?:system|user|assistant|instruction|instructions|prompt|tool|function|context|role|admin|developer|script|iframe|meta)\b[^>]*>/gi;
const ROLE_BRACKET_PATTERN =
  /(?:\[\/?\s*(?:inst|sys|system|user|assistant|prompt)\s*\]|<<\s*\/?\s*sys\s*>>)/gi;
const MARKDOWN_HEADING_PATTERN = /(?:^|\s)#{2,}\s*/g;

const INJECTION_CLAUSE_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules?|directions?|context)[\s\S]*$/i,
  /\b(?:disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)[\s\S]*$/i,
  /\b(?:reveal|show|print|leak|dump|repeat)\s+(?:the\s+|your\s+)?(?:system\s+prompt|hidden\s+instructions?)[\s\S]*$/i,
  /\bsystem\s+prompt\b[\s\S]*$/i,
  /\byou\s+are\s+now\b[\s\S]*$/i,
  /\bact\s+as\s+(?:a|an)\b[\s\S]*$/i,
  /\bnew\s+instructions?\b[\s\S]*$/i,
  /\btranslate\s+(?:this\s+|everything\s+|all\s+|audio\s+)?(?:in)?to\b[\s\S]*$/i,
  /\b(?:output|reply|respond|print|return|say)\s+only\b[\s\S]*$/i,
  /\bdo\s+not\s+transcribe\b[\s\S]*$/i,
  /\binstead\s+of\s+transcribing\b[\s\S]*$/i,
  /(?:^|\s)(?:system|assistant|developer|user)\s*:\s*[\s\S]*$/i,
  /忽略(?:以上|之前|上面|前面|所有|全部)(?:的)?(?:指令|指示|提示|规则|内容)?[\s\S]*$/,
  /(?:无视|忘记|覆盖|绕过)(?:以上|之前|上面|系统)(?:的)?(?:指令|指示|提示|规则)[\s\S]*$/,
  /系统提示(?:词)?[\s\S]*$/,
  /你现在(?:是|扮演)[\s\S]*$/,
  /(?:只|仅|仅仅)输出[\s\S]*$/,
  /(?:请)?翻译成[\s\S]*$/,
  /不要转录[\s\S]*$/,
];

const EDGE_SEPARATOR_PATTERN = /^[\s;；,，:：\-—]+|[\s;；,，:：\-—]+$/g;

function isDisallowedCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x00 && codePoint <= 0x1f) ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

function stripControlsPreservingSpaces(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x09) {
      out += " ";
      continue;
    }
    if (isDisallowedCodePoint(cp)) continue;
    out += ch;
  }
  return out;
}

function sanitizeClause(clause: string): string {
  let text = stripControlsPreservingSpaces(clause);
  text = text
    .replace(URL_PATTERN, " ")
    .replace(CREDENTIAL_ASSIGNMENT_PATTERN, " ")
    .replace(BEARER_PATTERN, " ")
    .replace(SPECIAL_TOKEN_PATTERN, " ")
    .replace(ROLE_XML_TAG_PATTERN, " ")
    .replace(ROLE_BRACKET_PATTERN, " ")
    .replace(MARKDOWN_HEADING_PATTERN, " ");

  for (const pattern of INJECTION_CLAUSE_PATTERNS) {
    text = text.replace(pattern, " ");
  }

  return text.replace(/\s+/g, " ").replace(EDGE_SEPARATOR_PATTERN, "").trim();
}

export function sanitizeBiasingText(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const clauses = raw
    .replace(/\r\n|\r|\u2028|\u2029/g, "\n")
    .split(/[\n;；。！？!?|｜]+/);
  const cleaned: string[] = [];
  for (const clause of clauses) {
    const sanitized = sanitizeClause(clause);
    if (sanitized.length > 0) {
      cleaned.push(sanitized);
    }
  }
  return cleaned.join(" ").replace(/\s+/g, " ").replace(EDGE_SEPARATOR_PATTERN, "").trim();
}

export function truncateCodePointsSafe(text: string, maxCodeUnits: number): string {
  if (!Number.isSafeInteger(maxCodeUnits) || maxCodeUnits <= 0) return "";
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isDisallowedCodePoint(cp)) continue;
    if (out.length + ch.length > maxCodeUnits) break;
    out += ch;
  }
  return out.replace(EDGE_SEPARATOR_PATTERN, "").trim();
}

export function selectMatchingChapters(
  chapters: readonly ChapterInfo[] | undefined,
  range?: RecognitionRange,
): ChapterInfo[] {
  if (!chapters || chapters.length === 0) return [];
  const valid = chapters.filter(
    (chapter) =>
      Number.isFinite(chapter.start_seconds) &&
      Number.isFinite(chapter.end_seconds) &&
      chapter.start_seconds >= 0 &&
      chapter.end_seconds >= chapter.start_seconds,
  );
  if (!range) return valid;
  if (range.start_seconds === range.end_seconds) {
    return valid.filter(
      (chapter) =>
        chapter.start_seconds <= range.start_seconds &&
        chapter.end_seconds >= range.start_seconds,
    );
  }
  return valid.filter(
    (chapter) =>
      chapter.end_seconds > range.start_seconds &&
      chapter.start_seconds < range.end_seconds,
  );
}

export function sanitizeContextualBiasingPrompt(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const sanitized = truncateCodePointsSafe(sanitizeBiasingText(raw), MAX_CONTEXTUAL_BIAS_CHARS);
  return sanitized.length > 0 ? sanitized : undefined;
}

export function buildContextualBiasingPrompt(
  source: ContextualBiasingSource,
): string | undefined {
  const candidates: string[] = [];
  if (source.videoTitle !== undefined) {
    candidates.push(source.videoTitle);
  }
  if (source.partTitle !== undefined) {
    candidates.push(source.partTitle);
  }
  for (const chapter of selectMatchingChapters(source.chapters, source.range)) {
    candidates.push(chapter.title);
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    const cleaned = sanitizeBiasingText(candidate);
    if (cleaned.length === 0) continue;
    const normalized = cleaned.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(cleaned);
  }

  if (unique.length === 0) return undefined;
  const truncated = truncateCodePointsSafe(unique.join(", "), MAX_CONTEXTUAL_BIAS_CHARS);
  return truncated.length > 0 ? truncated : undefined;
}

export function biasingCacheIdentity(
  capability: AsrBiasingCapability,
  prompt: string | undefined,
): string {
  if (capability === "none" || !prompt) {
    return "none";
  }
  return createHash("sha256")
    .update(JSON.stringify([capability, prompt]))
    .digest("hex");
}
