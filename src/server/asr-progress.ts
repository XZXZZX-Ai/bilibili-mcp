import type { ProgressNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  ASR_PROGRESS_INTERVAL_MS,
  type AsrProgressEvent,
  type AsrProgressObserver,
} from "../asr/progress.js";
import { logger } from "../utils/logger.js";

const stages = {
  download: { from: 0, to: 20, message: "Downloading audio" },
  model_load: { from: 21, to: 30, message: "Loading ASR model" },
  transcribing: { from: 31, to: 99, message: "Transcribing audio" },
  complete: { from: 100, to: 100, message: "ASR complete" },
} satisfies Record<AsrProgressEvent["stage"], { from: number; to: number; message: string }>;

function fraction(event: AsrProgressEvent): number {
  switch (event.stage) {
    case "download":
      return event.totalBytes ? event.receivedBytes / event.totalBytes : 0;
    case "model_load":
      return 0;
    case "transcribing":
      return event.durationSeconds ? event.endSeconds / event.durationSeconds : 0;
    case "complete":
      return 1;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function createAsrProgressObserver(
  progressToken: string | number,
  sendNotification: (notification: ProgressNotification) => Promise<void>,
  signal?: AbortSignal,
): AsrProgressObserver {
  let lastStage: AsrProgressEvent["stage"] | undefined;
  let lastProgress = -1;
  let lastAt = 0;
  let loggedDeliveryError = false;
  return (event) => {
    if (signal?.aborted) return;
    const now = Date.now();
    const { from, to, message } = stages[event.stage];
    if (event.stage === lastStage && now - lastAt < ASR_PROGRESS_INTERVAL_MS) return;
    if (lastProgress >= to) return;
    const ratio = Math.min(1, Math.max(0, fraction(event)));
    const estimate = from + (Number.isFinite(ratio) ? ratio : 0) * (to - from);
    const progress = Math.min(to, Math.max(estimate, lastProgress + 0.01));
    lastStage = event.stage;
    lastProgress = progress;
    lastAt = now;

    void (async () => {
      try {
        await sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress, total: 100, message },
        });
      } catch {
        if (loggedDeliveryError) return;
        loggedDeliveryError = true;
        logger.warn("Could not deliver ASR progress", {}, { type: "mcp-progress" });
      }
    })();
  };
}
