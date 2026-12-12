import { createHash } from "node:crypto";
import {
  deriveAsrPaths, readAsrState,
  type AsrExecutionProfile, type AsrModelKey, type AsrPaths, type AsrState,
} from "./state.js";

export interface AsrProvider {
  kind: "faster-whisper";
  paths: AsrPaths;
  state: AsrState;
}

export interface AsrProvenance {
  provider: "faster-whisper";
  model: AsrModelKey;
  device: AsrExecutionProfile["device"];
  timing: "speech_segment";
}

export function readAsrProvider(
  paths = deriveAsrPaths(),
  readState: (file: string) => AsrState = readAsrState,
): AsrProvider {
  return { kind: "faster-whisper", paths, state: readState(paths.stateFile) };
}

export function providerIdentity(
  { kind, paths, state }: AsrProvider,
  profile = state.executionProfile,
): string {
  const identity = [kind, paths, state.kind, state.runtime, state.modelKey, state.revision, profile];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
