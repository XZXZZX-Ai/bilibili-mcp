import { isCookieValue, type BilibiliCredentials } from "./credentials.js";

export const MAX_CREDENTIAL_PASTE_BYTES = 64 * 1024;
export const credentialFieldLabels = {
  sessdata: "SESSDATA",
  bili_jct: "bili_jct",
  dedeuserid: "DedeUserID",
} as const;

type CookieFields = Omit<BilibiliCredentials, "expiresAt">;
export type CredentialField = keyof CookieFields;
type Entry = readonly [string, unknown];
type FormatError = "not-text" | "too-large" | "empty" | "unrecognized" | "invalid-json";
type PasteFields = {
  recognized: CredentialField[];
  missing: CredentialField[];
};
export type CredentialPasteResult = PasteFields & (
  | { kind: "complete"; fields: CookieFields }
  | { kind: "partial"; fields: Partial<CookieFields>; format: "bare" | "structured" }
  | { kind: "error"; fields: Partial<CookieFields>; reason: FormatError | "invalid-fields"; invalid: CredentialField[] }
);

export const credentialFields = ["sessdata", "bili_jct", "dedeuserid"] as const;
const cookieHeader = /^[ \t]*cookie[ \t]*:[ \t]*/i;
const curlCommand = /^(?:curl(?:\.exe)?|invoke-webrequest|iwr)(?=\s|$)/i;
const powershellHeaderOption = /(?:^|\s)-headers(?=\s+@\{)/i;
const powershellHeaderTable = /^\s*@\{((?:[^}"']|"[^"]*"|'[^']*')*)\}/;

export function hasCredentialPasteContinuation(text: string): boolean {
  const head = text.trimStart();
  if (!curlCommand.test(head)) return !head.startsWith("{") && !head.startsWith("[") && text.includes("\n");
  if (/[\\^`][ \t]*$/.test(text)) return true;
  const headers = powershellHeaderOption.exec(text);
  return headers !== null && !powershellHeaderTable.test(text.slice(headers.index + headers[0].length));
}

function unquote(text: string): string {
  const first = text[0];
  return (first === '"' || first === "'") && text.endsWith(first) && text.length > 1
    ? text.slice(1, -1)
    : text;
}

function cookieEntries(input: string): Entry[] {
  const outer = unquote(input.replace(/^(?:\r?\n|[ \t])+|(?<![ \n])(?:\r?\n| )+$/g, ""));
  const text = unquote(outer.replace(cookieHeader, ""));
  const entries: Entry[] = [];
  for (const part of text.split(/;|\r?\n/)) {
    const pair = /^[ \t]*([\w.-]+)[ \t]*= *(.*)$/s.exec(part);
    if (pair) entries.push([pair[1], unquote(pair[2].replace(/(?<! ) +$/, ""))]);
  }
  return entries;
}

function jsonEntries(text: string): Entry[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry: unknown): Entry[] =>
      typeof entry === "object" && entry !== null && "name" in entry && typeof entry.name === "string"
        ? [[entry.name, "value" in entry ? entry.value : undefined]]
        : []);
  }
  return typeof value === "object" && value !== null ? Object.entries(value) : [];
}

function curlEntries(text: string): Entry[] {
  const continued = text.replace(/[\\^`][ \t]*\r?\n/g, " ");
  const command = continued.includes('^"') ? continued.replace(/\^([^\r\n])/g, "$1") : continued;
  const args = Array.from(command.matchAll(/(?:[^\s"'\\]|\\[^\r\n]|"[^"]*"|'[^']*')+/g));
  const entries: Entry[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (/^-headers$/i.test(arg[0])) {
      const table = powershellHeaderTable.exec(command.slice(arg.index + arg[0].length));
      if (table) {
        for (const [entry] of table[1].matchAll(/(?:[^;\r\n"']|"[^"]*"|'[^']*')+/g)) {
          const cookie = /^[ \t]*(?:"cookie"|'cookie'|cookie)[ \t]*=[ \t]*("[^"]*"|'[^']*')[ \t]*$/i.exec(entry);
          if (cookie) entries.push(...cookieEntries(cookie[1]));
        }
      }
      break;
    }
    const option = /^(--header|--cookie)(?:=(.*))?$|^(-H|-b)(.*)$/s.exec(arg[0]);
    if (!option) continue;
    const name = option[1] ?? option[3];
    const inline = option[1] ? option[2] : option[4] || undefined;
    const value = unquote(inline ?? args[++index]?.[0] ?? "");
    if (name === "-b" || name === "--cookie" || cookieHeader.test(value)) {
      entries.push(...cookieEntries(value));
    }
  }
  return entries;
}

export function credentialPasteFormatError(reason: FormatError): CredentialPasteResult {
  return { kind: "error", reason, fields: {}, recognized: [], missing: [...credentialFields], invalid: [] };
}

export function parseCredentialPaste(input: unknown, bareField: CredentialField = "sessdata"): CredentialPasteResult {
  if (typeof input !== "string") return credentialPasteFormatError("not-text");
  if (input.length > MAX_CREDENTIAL_PASTE_BYTES || Buffer.byteLength(input) > MAX_CREDENTIAL_PASTE_BYTES) {
    return credentialPasteFormatError("too-large");
  }
  const text = input.trim();
  if (text === "") return credentialPasteFormatError("empty");

  let entries: Entry[] | null;
  let format: "bare" | "structured" = "structured";
  if (text.startsWith("{") || text.startsWith("[")) {
    entries = jsonEntries(text);
    if (!entries) return credentialPasteFormatError("invalid-json");
  } else if (curlCommand.test(text)) {
    entries = curlEntries(text);
  } else {
    entries = cookieEntries(input);
    const recognizedKey = entries.some(([key]) => credentialFields.some((field) => field === key.toLowerCase()));
    const bare = unquote(input.replace(/^ +|(?<! ) +$/g, ""));
    if (!recognizedKey && !cookieHeader.test(unquote(text)) && !/[;\r\n]/.test(bare) &&
        (entries.length === 0 || /^[^=]+={1,2}$/.test(bare))) {
      entries = [[bareField, bare]];
      format = "bare";
    }
  }

  const fields: Partial<CookieFields> = {};
  const seen = new Set<CredentialField>();
  const invalidFields = new Set<CredentialField>();
  for (const [key, value] of entries) {
    const field = credentialFields.find((name) => name === key.toLowerCase());
    if (!field) continue;
    seen.add(field);
    const valid = typeof value === "string" && !/[\r\n]/.test(value) &&
      (field === "dedeuserid" ? /^[1-9]\d*$/.test(value) : isCookieValue(value));
    if (!valid || (fields[field] !== undefined && fields[field] !== value)) {
      invalidFields.add(field);
      delete fields[field];
    } else if (!invalidFields.has(field)) {
      fields[field] = value;
    }
  }
  if (seen.size === 0) return credentialPasteFormatError("unrecognized");
  const recognized = credentialFields.filter((field) => seen.has(field));
  const missing = credentialFields.filter((field) => !seen.has(field));
  const invalid = credentialFields.filter((field) => invalidFields.has(field));
  if (invalid.length) return { kind: "error", reason: "invalid-fields", fields, recognized, missing, invalid };
  const { sessdata, bili_jct, dedeuserid } = fields;
  if (sessdata !== undefined && bili_jct !== undefined && dedeuserid !== undefined) {
    return { kind: "complete", fields: { sessdata, bili_jct, dedeuserid }, recognized, missing };
  }
  return { kind: "partial", fields, recognized, missing, format };
}
