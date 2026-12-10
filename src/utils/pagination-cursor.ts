import { createHash } from "node:crypto";
import { ValidationError } from "./errors.js";

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CHECKED_CURSOR = "~".charCodeAt(0);
const CHECKSUM_BYTES = 8;

function checksum(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest().subarray(0, CHECKSUM_BYTES);
}

export function encodeCursor(payload: object, offset?: string): string {
  const json = JSON.stringify(payload);
  const bytes = Buffer.from(offset === undefined ? json : json + "\n" + offset);
  return Buffer.concat([Buffer.from([CHECKED_CURSOR]), checksum(bytes), bytes]).toString("base64url");
}

export function decodeCursor(cursor: unknown): Record<string, unknown> {
  if (typeof cursor !== "string") throw new ValidationError("cursor must be a string");
  if (cursor.length < 1 || cursor.length > 256) {
    throw new ValidationError("cursor length must be between 1 and 256");
  }
  if (!BASE64URL.test(cursor)) throw new ValidationError("cursor must contain only base64url characters");
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) throw new ValidationError("cursor is not valid base64url");

  const checksummed = bytes[0] === CHECKED_CURSOR;
  const payload = checksummed ? bytes.subarray(1 + CHECKSUM_BYTES) : bytes;
  if (checksummed && !checksum(payload).equals(bytes.subarray(1, 1 + CHECKSUM_BYTES))) {
    throw new ValidationError("cursor checksum does not match");
  }
  const raw = payload.toString("utf8");
  const separator = checksummed ? raw.indexOf("\n") : -1;
  let decoded: unknown;
  try {
    decoded = JSON.parse(separator < 0 ? raw : raw.slice(0, separator));
  } catch {
    throw new ValidationError("cursor is not valid JSON");
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new ValidationError("cursor payload must be a JSON object");
  }
  if (separator < 0) return Object.fromEntries(Object.entries(decoded));
  if (!("section" in decoded) || decoded.section !== "dynamics" || "offset" in decoded) {
    throw new ValidationError("cursor contains an unexpected offset");
  }
  return { ...decoded, offset: raw.slice(separator + 1) };
}

export function assertCursorFields(payload: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(payload).some((field) => !fields.includes(field))) {
    throw new ValidationError("cursor contains unexpected fields");
  }
}
