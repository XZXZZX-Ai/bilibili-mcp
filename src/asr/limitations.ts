import type { SubtitleBodyItem } from "../bilibili/types.js";

export type AsrLimitation = "repetition_loop" | "empty_speech";

const CONSECUTIVE_CUE_REPEAT_THRESHOLD = 4;
const MULTI_CUE_MIN_COUNT = 6;
const MULTI_CUE_DUPLICATE_RATIO_THRESHOLD = 0.5;
const INTRA_CUE_PHRASE_LOOP = /(.{3,32}?)\1{3,}/u;

function normalizeCue(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function detectRepetitionLoop(segments: readonly SubtitleBodyItem[]): boolean {
  let previous = "";
  let consecutiveRun = 0;
  let consecutiveDuplicates = 0;
  let nonEmptyCount = 0;

  for (const segment of segments) {
    const normalized = normalizeCue(segment.content);
    if (normalized.length === 0) continue;

    if (INTRA_CUE_PHRASE_LOOP.test(normalized)) {
      return true;
    }

    nonEmptyCount += 1;
    if (normalized === previous) {
      consecutiveRun += 1;
      consecutiveDuplicates += 1;
      if (consecutiveRun >= CONSECUTIVE_CUE_REPEAT_THRESHOLD) {
        return true;
      }
    } else {
      previous = normalized;
      consecutiveRun = 1;
    }
  }

  if (
    nonEmptyCount >= MULTI_CUE_MIN_COUNT &&
    consecutiveDuplicates / (nonEmptyCount - 1) >= MULTI_CUE_DUPLICATE_RATIO_THRESHOLD
  ) {
    return true;
  }

  return false;
}

export function collectAsrLimitations(
  segments: readonly SubtitleBodyItem[],
  existing?: readonly AsrLimitation[],
  options: { activeSpeechSeconds?: number; text?: string } = {},
): AsrLimitation[] {
  const result: AsrLimitation[] = [];
  const add = (limitation: AsrLimitation) => {
    if (!result.includes(limitation)) {
      result.push(limitation);
    }
  };

  if (existing) {
    for (const item of existing) {
      add(item);
    }
  }

  if (options.activeSpeechSeconds === 0) {
    add("empty_speech");
  }

  if (detectRepetitionLoop(segments)) {
    add("repetition_loop");
  }

  return result;
}
