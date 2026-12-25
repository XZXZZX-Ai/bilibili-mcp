/**
 * 错误处理模块
 * 提供详细的错误类型和错误处理功能
 */

import type { SubtitleVerification } from "../bilibili/types.js";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class BVIdError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'BVIdError';
  }
}

export class InputLengthError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'InputLengthError';
  }
}

export class UnsafeInputError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeInputError';
  }
}

export class NetworkError extends Error {
  constructor(
    message: string,
    public originalError?: Error,
    public url?: string,
    public statusCode?: number
  ) {
    super(message);
    this.name = 'NetworkError';
  }
}

export type UpstreamEndpointFamily =
  | "search"
  | "comments"
  | "creator_content"
  | "favorites"
  | "video"
  | "short_link";

type UpstreamRiskCause =
  | { kind: "risk_352" }
  | { kind: "http_412" }
  | { kind: "cooldown"; retryAfterSeconds: number };

export class UpstreamRiskControlError extends Error {
  constructor(
    readonly endpointFamily: UpstreamEndpointFamily,
    readonly risk: UpstreamRiskCause,
  ) {
    super("Bilibili upstream risk control");
    this.name = "UpstreamRiskControlError";
  }

  get causeKind(): UpstreamRiskCause["kind"] {
    return this.risk.kind;
  }

  get apiCode(): -352 | undefined {
    return this.risk.kind === "risk_352" ? -352 : undefined;
  }

  get statusCode(): 412 | undefined {
    return this.risk.kind === "http_412" ? 412 : undefined;
  }

  get retryAfterSeconds(): number | undefined {
    return this.risk.kind === "cooldown" ? this.risk.retryAfterSeconds : undefined;
  }
}

export function isHttp412(error: unknown): boolean {
  return (error instanceof NetworkError || error instanceof UpstreamRiskControlError)
    && error.statusCode === 412;
}

export class TimeoutError extends Error {
  constructor(message: string, public timeoutMs: number) {
    super(message);
    this.name = 'TimeoutError';
  }
}

export class ShortLinkFakeIpDnsError extends Error {
  constructor() {
    super("Bilibili short-link connection through standard Fake-IP failed");
    this.name = "ShortLinkFakeIpDnsError";
  }
}

export class ResourceLimitError extends Error {
  constructor(
    message: string,
    public resource: string,
    public limit: number,
  ) {
    super(message);
    this.name = "ResourceLimitError";
  }
}

export class UpstreamResponseError extends Error {
  constructor(message: string = "Remote service returned an invalid response") {
    super(message);
    this.name = "UpstreamResponseError";
  }
}

export class BilibiliAPIError extends Error {
  constructor(
    message: string,
    public code: string,
    public statusCode?: number,
    public originalError?: any
  ) {
    super(message);
    this.name = 'BilibiliAPIError';
  }
}

export class PaidVideoError extends Error {
  constructor(message: string = '该视频为付费内容，无法获取完整信息') {
    super(message);
    this.name = 'PaidVideoError';
  }
}

export class NoSubtitleError extends Error {
  constructor(message = '该视频没有可用的字幕', public verification?: SubtitleVerification) {
    super(message);
    this.name = 'NoSubtitleError';
  }
}

export type AsrErrorCode =
  | "ASR_NOT_READY"
  | "ASR_AUDIO_UNAVAILABLE"
  | "ASR_FAKE_IP_DNS"
  | "ASR_LIMIT_EXCEEDED"
  | "ASR_BUDGET_EXCEEDED"
  | "ASR_BUSY"
  | "ASR_TRANSCRIPTION_TIMEOUT"
  | "ASR_TRANSCRIPTION_FAILED"
  | "ASR_TIMING_UNSUPPORTED"
  | "ASR_RANGE_UNSUPPORTED"
  | "ASR_OUTPUT_INVALID";

export interface AsrBudgetDetails {
  readonly budget_seconds: number;
  readonly requested_seconds: number;
  readonly active_speech_seconds?: number;
  readonly suggested_chapters?: ReadonlyArray<{
    readonly title: string;
    readonly start_seconds: number;
    readonly end_seconds: number;
  }>;
  readonly suggested_ranges?: ReadonlyArray<{
    readonly start_seconds: number;
    readonly end_seconds: number;
  }>;
}

export class AsrError extends Error {
  constructor(
    public code: AsrErrorCode,
    message: string,
    public retryable: boolean = false,
    public reason?: "retired_funasr",
    public details?: AsrBudgetDetails,
  ) {
    super(message);
    this.name = "AsrError";
  }
}

export class CommentsDisabledError extends Error {
  constructor(message: string = '该视频的评论功能已被禁用或限制访问') {
    super(message);
    this.name = 'CommentsDisabledError';
  }
}

/**
 * 分类错误类型
 */
export function categorizeError(error: any): Error {
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return new TimeoutError('Request aborted due to timeout', 30000);
    }
    if (error.name === 'FetchError' || (error as any).code === 'ECONNRESET') {
      return new NetworkError('Network error', error);
    }
  }
  return error;
}

/**
 * 安全地处理输入验证错误
 */
export function handleValidationError(error: unknown): never {
  if (error instanceof ValidationError) {
    throw error;
  }
  
  if (error instanceof Error) {
    throw new ValidationError(`Validation failed: ${error.message}`);
  }
  
  throw new ValidationError('Unknown validation error');
}
