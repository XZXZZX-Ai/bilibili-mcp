/**
 * BV号工具模块
 * 提供BV号和AV号的提取、转换、验证和处理功能
 */

import { BVIdError } from "./errors.js";

const AV_XOR_CODE = 23442827791579n;
const AV_MAX_AID = 1n << 51n;
const BV_BASE = 58n;
const BV_ALPHABET =
  "FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf";
const VIDEO_HOSTS = new Set(["www.bilibili.com", "m.bilibili.com", "bilibili.com"]);
const VIDEO_PATH_PREFIX = /^\/(?:s\/)?video(?:\/|$)/i;
const VIDEO_BV_PATH = /^\/(?:s\/)?video\/(BV[A-Za-z0-9]{10})(?:\/|$)/;
const VIDEO_AV_PATH = /^\/(?:s\/)?video\/[aA][vV]([1-9]\d*)(?:\/|$)/;
const STANDALONE_AV_ID = /^[aA][vV]([1-9]\d*)$/;
const BOUNDED_BV_ID = /(?<![A-Za-z0-9])(BV[a-zA-Z0-9]{10})(?![A-Za-z0-9])/;
const EMBEDDED_URL_PATTERN = /(?<![\x21-\x7e])https?:\/\/[\x21-\x7e]+/gi;
const EMBEDDED_SCHEMELESS_BILIBILI_URL_PATTERN =
  /(?<![\x21-\x7e])(?:\/\/)?(?:(?:www|m)\.)?bilibili\.com\/[\x21-\x7e]*/gi;
const UNSAFE_ADJACENT_URL_CHAR =
  /[\x00-\x1f\x7f\u0080-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function isStandaloneAsciiUrl(text: string): boolean {
  return /^[\x21-\x7e]+$/.test(text) && URL.canParse(text);
}

function isUnsafeAdjacentChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const ch = text[index];
  const code = ch.charCodeAt(0);
  if (code >= 0xd800 && code <= 0xdfff) {
    const isValidHigh =
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff;
    const isValidLow =
      code >= 0xdc00 &&
      index - 1 >= 0 &&
      text.charCodeAt(index - 1) >= 0xd800 &&
      text.charCodeAt(index - 1) <= 0xdbff;
    return !isValidHigh && !isValidLow;
  }
  return UNSAFE_ADJACENT_URL_CHAR.test(ch);
}

function extractFromOfficialVideoUrl(parsed: URL): string | undefined {
  if (!VIDEO_HOSTS.has(parsed.hostname.toLowerCase())) {
    return undefined;
  }
  const bvPathMatch = VIDEO_BV_PATH.exec(parsed.pathname);
  if (bvPathMatch) {
    return bvPathMatch[1];
  }
  const avPathMatch = VIDEO_AV_PATH.exec(parsed.pathname);
  if (avPathMatch) {
    return avIdToBVId(avPathMatch[1]);
  }
  if (VIDEO_PATH_PREFIX.test(parsed.pathname)) {
    throw new BVIdError("Invalid Bilibili video ID or URL");
  }
  return undefined;
}

/**
 * 将正整数 AV 号（aid）无损转换为标准大小写 BV 号（Bilibili 52-bit 算法）。
 * 支持历史短 AV 号和当前 15 位以上大 AV 号（1 <= aid < 2^51）。
 */
export function avIdToBVId(aidInput: bigint | number | string): string {
  let aid: bigint;
  if (typeof aidInput === "bigint") {
    aid = aidInput;
  } else if (typeof aidInput === "number") {
    if (!Number.isSafeInteger(aidInput) || aidInput < 1) {
      throw new BVIdError("Invalid Bilibili video ID or URL");
    }
    aid = BigInt(aidInput);
  } else if (typeof aidInput === "string" && /^[1-9]\d*$/.test(aidInput)) {
    aid = BigInt(aidInput);
  } else {
    throw new BVIdError("Invalid Bilibili video ID or URL");
  }

  if (aid < 1n || aid >= AV_MAX_AID) {
    throw new BVIdError("Invalid Bilibili video ID or URL");
  }

  const bytes = ["B", "V", "1", "0", "0", "0", "0", "0", "0", "0", "0", "0"];
  let bvIndex = bytes.length - 1;
  let tmp = (AV_MAX_AID | aid) ^ AV_XOR_CODE;
  while (tmp > 0n) {
    bytes[bvIndex] = BV_ALPHABET[Number(tmp % BV_BASE)];
    tmp /= BV_BASE;
    bvIndex -= 1;
  }
  [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
  [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
  return bytes.join("");
}

/**
 * 从输入字符串中提取BV号
 * 支持直接BV号、AV号，或包含BV号/AV号的 Bilibili URL
 * @param input 输入字符串（BV号、AV号或URL）
 * @returns 提取的BV号
 * @throws 当无法提取BV号时抛出 BVIdError（ValidationError 子类）
 */
export function extractBVId(input: string): string {
  if (!input) {
    throw new BVIdError("Input cannot be empty");
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new BVIdError("Input cannot be empty");
  }

  // 独立 URL 路径优先：避免 query/fragment 中的无关参数覆盖路径中的真实视频 ID
  if (isStandaloneAsciiUrl(trimmed)) {
    const parsed = new URL(trimmed);
    const fromOfficialUrl = extractFromOfficialVideoUrl(parsed);
    if (fromOfficialUrl) {
      return fromOfficialUrl;
    }
    const urlBvMatch = BOUNDED_BV_ID.exec(trimmed);
    if (urlBvMatch) {
      return urlBvMatch[1];
    }
    throw new BVIdError("Invalid Bilibili video ID or URL");
  }

  // 分享文案或混合文本中可能夹带官方 Bilibili 链接：优先按嵌入 URL 路径解析，避免被 query 中的无关 BV 参数干扰
  for (const match of trimmed.matchAll(EMBEDDED_URL_PATTERN)) {
    const token = match[0];
    const start = match.index ?? 0;
    const end = start + token.length;
    if (!URL.canParse(token)) continue;
    const parsed = new URL(token);
    if (
      VIDEO_HOSTS.has(parsed.hostname.toLowerCase()) &&
      (isUnsafeAdjacentChar(trimmed, start - 1) ||
        isUnsafeAdjacentChar(trimmed, end))
    ) {
      throw new BVIdError("Invalid Bilibili video ID or URL");
    }
    const fromOfficialUrl = extractFromOfficialVideoUrl(parsed);
    if (fromOfficialUrl) {
      return fromOfficialUrl;
    }
  }

  // 无协议的官方 Bilibili 链接（如 www.bilibili.com/video/av117846386416230）
  for (const match of trimmed.matchAll(EMBEDDED_SCHEMELESS_BILIBILI_URL_PATTERN)) {
    const token = match[0];
    const start = match.index ?? 0;
    const end = start + token.length;
    if (
      isUnsafeAdjacentChar(trimmed, start - 1) ||
      isUnsafeAdjacentChar(trimmed, end)
    ) {
      throw new BVIdError("Invalid Bilibili video ID or URL");
    }
    const candidate = token.startsWith("//")
      ? `https:${token}`
      : `https://${token}`;
    if (!URL.canParse(candidate)) continue;
    const fromOfficialUrl = extractFromOfficialVideoUrl(new URL(candidate));
    if (fromOfficialUrl) {
      return fromOfficialUrl;
    }
  }

  // 尝试从普通文本或非 /video/ 链接中提取独立 BV 号
  const bvMatch = BOUNDED_BV_ID.exec(trimmed);
  if (bvMatch) {
    return bvMatch[1];
  }

  // 直接验证是否为独立 AV 号（如 av117846386416230 / AV170001）
  const standaloneAvMatch = STANDALONE_AV_ID.exec(trimmed);
  if (standaloneAvMatch) {
    return avIdToBVId(standaloneAvMatch[1]);
  }

  throw new BVIdError("Invalid Bilibili video ID or URL");
}

/**
 * 验证BV号格式是否正确
 * @param bvid BV号
 * @returns 是否为有效的BV号
 */
export function isValidBVId(bvid: string): boolean {
  if (!bvid) {
    return false;
  }

  // BV号格式：BV + 10个字符（字母数字组合）
  return /^BV[A-Za-z0-9]{10}$/.test(bvid);
}

/**
 * 验证BV号格式并检查基本有效性
 * @param bvid BV号
 * @throws 当BV号无效时抛出错误
 */
export function validateBVId(bvid: string): void {
  if (!bvid) {
    throw new Error('BV ID cannot be empty');
  }
  
  if (bvid.length !== 12) {
    throw new Error(`Invalid BV ID length: expected 12 characters, got ${bvid.length}`);
  }
  
  if (!isValidBVId(bvid)) {
    throw new Error('Invalid BV ID format');
  }
}

/**
 * 标准化BV号输入
 * 清理输入并提取标准大小写BV号（BV号为大小写敏感的 Base58 编码）
 * @param input 输入字符串
 * @returns 标准化的BV号（保留精确大小写）
 */
export function normalizeBVId(input: string): string {
  if (!input) {
    throw new Error('Input cannot be empty');
  }

  // 清理输入
  const cleaned = input.trim();

  // 提取BV号（保留精确 Base58 大小写，禁止大小写折叠）
  return extractBVId(cleaned);
}

/**
 * 从BV号创建标准URL
 * @param bvid BV号
 * @returns Bilibili视频标准URL
 */
export function createVideoUrl(bvid: string): string {
  const normalizedBvid = normalizeBVId(bvid);
  return `https://www.bilibili.com/video/${normalizedBvid}`;
}

/**
 * 检查输入是否包含BV号
 * @param input 输入字符串
 * @returns 是否包含BV号
 */
export function containsBVId(input: string): boolean {
  if (!input) {
    return false;
  }
  return /BV[A-Za-z0-9]{10}/.test(input);
}
