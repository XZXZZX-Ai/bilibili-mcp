import { createHash } from "node:crypto";
import {
  buildLocalAsrSummary, deriveAsrPaths, readAsrState, resolveModelSpec, ASR_PINNED_RUNTIME,
  ASR_CPU_EXECUTION_PROFILE, ASR_CUDA_EXECUTION_PROFILE, type LocalAsrSummary,
  type AsrExecutionProfile, type AsrModelKey, type AsrPaths, type AsrState,
} from "./state.js";
import { hasLayout, hasRuntime, readSelection, type ImportedModel } from "./selection.js";

export interface AsrProvider {
  kind: "faster-whisper";
  ownership?: "imported";
  paths: AsrPaths;
  state: AsrState;
}

export interface AsrProvenance {
  provider: "faster-whisper";
  ownership?: "imported";
  model: AsrModelKey;
  device: AsrExecutionProfile["device"];
  timing: "speech_segment";
}

function importedState({ model, directory, device }: ImportedModel, paths: AsrPaths): AsrState {
  const spec = resolveModelSpec(model);
  try {
    if (!hasLayout(directory, model) || !hasRuntime(paths.venv)) return { kind: "incomplete" };
  } catch {
    return { kind: "incomplete" };
  }
  return {
    kind: "ready", model: spec.repository, revision: spec.revision, modelKey: model,
    runtime: ASR_PINNED_RUNTIME, deviceReadiness: "ready", migrationStatus: "completed",
    executionProfile: device === "cpu" ? ASR_CPU_EXECUTION_PROFILE : ASR_CUDA_EXECUTION_PROFILE,
  };
}

export function readAsrProvider(
  paths = deriveAsrPaths(),
  readState: (file: string) => AsrState = readAsrState,
): AsrProvider {
  const selected = readSelection(paths);
  if (!selected) return { kind: "faster-whisper", paths, state: readState(paths.stateFile) };
  if (selected.kind === "invalid") {
    return { kind: "faster-whisper", paths, state: { kind: "incomplete" } };
  }
  return {
    kind: "faster-whisper", ownership: "imported", paths: { ...paths, model: selected.directory },
    state: importedState(selected, paths),
  };
}

export function activeAsrSummary(readState = readAsrState, paths = deriveAsrPaths()): LocalAsrSummary {
  const { state, ownership } = readAsrProvider(paths, readState);
  const summary = buildLocalAsrSummary(() => state, paths);
  return ownership ? { ...summary, ownership } : summary;
}

export function providerIdentity(
  { kind, paths, state, ownership }: AsrProvider,
  profile = state.executionProfile,
): string {
  const identity = [kind, ownership, paths, state.kind, state.runtime, state.modelKey, state.revision, profile];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
