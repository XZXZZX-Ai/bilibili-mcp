import type { ChapterInfo } from "../bilibili/types.js";
import { boundedRemoteText } from "../utils/bounded-text.js";
import type { AsrBudgetDetails } from "../utils/errors.js";
import type { AsrProvider } from "./provider.js";
import type { AsrExecutionProfile } from "./state.js";
import { PADDING_SECONDS, recognitionWindow, type RecognitionRange } from "./whisper.js";

export type AsrPreset = "on-demand" | "smart";

export function recognitionPlan(preset: AsrPreset, fallback?: boolean, force?: boolean) {
  if (force) return "force";
  if (fallback !== undefined) return fallback ? "fallback" : "on-demand";
  return preset;
}

export const AUTOMATIC_RECOGNITION_MS = 120_000;
export const SMART_CPU_WHISPER_CAP_SECONDS = 120;
export const SMART_FAST_CAP_SECONDS = 600;
export const MAX_SUGGESTED_CHAPTERS = 8;
export const MAX_SUGGESTED_RANGES = 4;

export function smartPreDownloadCapSeconds(
  provider: AsrProvider,
  profile?: AsrExecutionProfile,
): number {
  switch (provider.kind) {
    case "service":
      return SMART_FAST_CAP_SECONDS;
    case "faster-whisper": {
      const device = profile?.device ?? provider.state.executionProfile?.device;
      return device === "cuda" ? SMART_FAST_CAP_SECONDS : SMART_CPU_WHISPER_CAP_SECONDS;
    }
    case "retired_funasr":
      return SMART_CPU_WHISPER_CAP_SECONDS;
    default: {
      const _exhaustive: never = provider;
      void _exhaustive;
      return SMART_CPU_WHISPER_CAP_SECONDS;
    }
  }
}

export function permitsSmartBudget(capSeconds: number, requestedSeconds: number): boolean {
  return Number.isFinite(capSeconds) &&
    capSeconds >= 0 &&
    Number.isFinite(requestedSeconds) &&
    requestedSeconds >= 0 &&
    requestedSeconds <= capSeconds;
}

function roundSeconds(value: number): number {
  return Math.round(value * 100) / 100;
}

export function buildBudgetExceededDetails(params: {
  readonly budgetSeconds: number;
  readonly requestedSeconds: number;
  readonly durationSeconds: number;
  readonly chapters?: readonly ChapterInfo[];
  readonly range?: RecognitionRange;
  readonly activeSpeechSeconds?: number;
  readonly supportsRange?: boolean;
}): AsrBudgetDetails {
  const {
    budgetSeconds,
    requestedSeconds,
    durationSeconds,
    chapters,
    range,
    activeSpeechSeconds,
    supportsRange = true,
  } = params;

  const base: {
    budget_seconds: number;
    requested_seconds: number;
    active_speech_seconds?: number;
  } = {
    budget_seconds: roundSeconds(budgetSeconds),
    requested_seconds: roundSeconds(requestedSeconds),
    ...(activeSpeechSeconds !== undefined && Number.isFinite(activeSpeechSeconds) && {
      active_speech_seconds: roundSeconds(activeSpeechSeconds),
    }),
  };

  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return base;
  }

  const validChapters = (chapters ?? [])
    .filter(
      (chapter) =>
        Number.isFinite(chapter.start_seconds) &&
        Number.isFinite(chapter.end_seconds) &&
        chapter.start_seconds >= 0 &&
        chapter.end_seconds > chapter.start_seconds,
    )
    .map((chapter) => ({
      title: boundedRemoteText(chapter.title, 120),
      start_seconds: roundSeconds(Math.max(0, chapter.start_seconds)),
      end_seconds: roundSeconds(Math.min(durationSeconds, chapter.end_seconds)),
    }))
    .filter((chapter) => chapter.end_seconds > chapter.start_seconds && chapter.title.length > 0);

  if (validChapters.length > 0) {
    const overlapping = range
      ? validChapters.filter((chapter) =>
          range.start_seconds === range.end_seconds
            ? chapter.start_seconds <= range.start_seconds && chapter.end_seconds >= range.start_seconds
            : chapter.end_seconds > range.start_seconds && chapter.start_seconds < range.end_seconds,
        )
      : validChapters;
    const pool = overlapping.length > 0 ? overlapping : validChapters;

    const fitsBudget = (chapter: { start_seconds: number; end_seconds: number }) => {
      if (!supportsRange) {
        return chapter.end_seconds - chapter.start_seconds <= budgetSeconds;
      }
      try {
        return recognitionWindow(chapter, durationSeconds).seconds <= budgetSeconds;
      } catch {
        return false;
      }
    };

    const fitting = pool.filter(fitsBudget);
    const remaining = pool.filter((chapter) => !fitsBudget(chapter));
    const suggestedChapters = [...fitting, ...remaining].slice(0, MAX_SUGGESTED_CHAPTERS);
    if (suggestedChapters.length > 0) {
      return { ...base, suggested_chapters: suggestedChapters };
    }
  }

  const spanStart = range ? Math.max(0, range.start_seconds) : 0;
  const spanEnd = range ? Math.min(durationSeconds, range.end_seconds) : durationSeconds;
  if (spanEnd <= spanStart || budgetSeconds <= 0) {
    return base;
  }

  const paddedAllowance = supportsRange && budgetSeconds > 2 * PADDING_SECONDS
    ? budgetSeconds - 2 * PADDING_SECONDS
    : budgetSeconds;
  const sliceWidth = Math.max(1, Math.floor(paddedAllowance));
  const suggestedRanges: Array<{ start_seconds: number; end_seconds: number }> = [];
  let cursor = spanStart;
  while (cursor < spanEnd && suggestedRanges.length < MAX_SUGGESTED_RANGES) {
    const nextEnd = Math.min(spanEnd, cursor + sliceWidth);
    if (nextEnd <= cursor) break;
    suggestedRanges.push({
      start_seconds: roundSeconds(cursor),
      end_seconds: roundSeconds(nextEnd),
    });
    cursor = nextEnd;
  }

  return suggestedRanges.length > 0
    ? { ...base, suggested_ranges: suggestedRanges }
    : base;
}
