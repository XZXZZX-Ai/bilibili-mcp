export type AsrProgressEvent =
  | { stage: "download"; receivedBytes: number; totalBytes?: number }
  | { stage: "model_load"; elapsedMs: number }
  | { stage: "transcribing"; segmentCount: number; endSeconds: number; durationSeconds?: number }
  | { stage: "complete" };

export type AsrProgressObserver = (event: AsrProgressEvent) => void;

export const ASR_PROGRESS_INTERVAL_MS = 2_000;
