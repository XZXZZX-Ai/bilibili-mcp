import { createHash } from "node:crypto";
import type { RecognitionRange } from "./whisper.js";
import {
  buildLocalAsrSummary, deriveAsrPaths, readAsrState, resolveModelSpec, ASR_PINNED_RUNTIME,
  ASR_CPU_EXECUTION_PROFILE, ASR_CUDA_EXECUTION_PROFILE, type LocalAsrSummary,
  type AsrExecutionProfile, type AsrModelKey, type AsrPaths, type AsrState,
} from "./state.js";
import { hasLayout, hasNanoLayout, hasRuntime, readSelection, type ImportedModel, type NanoEnvironment } from "./selection.js";

import { serviceKey, type LocalService } from "./service-config.js";

export type AsrProvider = WhisperProvider | NanoEnvironment | LocalService;

export interface WhisperProvider {
  kind: "faster-whisper";
  ownership?: "imported";
  paths: AsrPaths;
  state: AsrState;
}

export type AsrProvenance = {
  provider: "local_service";
  ownership: "user";
  model: string;
  timing: "speech_segment" | "untimed";
} | {
  provider: "funasr";
  ownership: "user";
  model: "Fun-ASR-Nano-2512";
  device: "cpu" | "cuda";
  timing: "fixed_window";
  window_seconds: 30;
} | {
  provider: "faster-whisper";
  coverage?: RecognitionRange;
  processed_seconds?: number;
  ownership?: "imported";
  model: AsrModelKey;
  profile?: "mandarin";
  device: AsrExecutionProfile["device"];
  timing: "speech_segment";
};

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
  if (selected.kind === "funasr" || selected.kind === "service") return selected;
  if (selected.kind === "invalid") {
    return { kind: "faster-whisper", paths, state: { kind: "incomplete" } };
  }
  return {
    kind: "faster-whisper", ownership: "imported", paths: { ...paths, model: selected.directory },
    state: importedState(selected, paths),
  };
}

export function activeAsrSummary(readState = readAsrState, paths = deriveAsrPaths()): LocalAsrSummary {
  const provider = readAsrProvider(paths, readState);
  if (provider.kind === "service") {
    const ready = !provider.useKey || !!configuredKey(provider);
    return {
      provider: "local_service", model: "local-service", ownership: "user",
      status: ready ? "ready" : "incomplete", device: null, compute_type: null,
      device_readiness: ready ? "ready" : "not_ready", migration_status: null, failure_category: null,
    };
  }
  if (provider.kind === "funasr") {
    const ready = hasNanoLayout(provider);
    return {
      provider: "funasr", model: "Fun-ASR-Nano-2512", timing: "fixed_window", ownership: "user",
      status: ready ? "ready" : "incomplete", device: ready ? provider.device : null, compute_type: null,
      device_readiness: ready ? "ready" : "not_ready", migration_status: null, failure_category: null,
    };
  }
  const { state, ownership } = provider;
  const summary = buildLocalAsrSummary(() => state, paths);
  return ownership ? { ...summary, ownership } : summary;
}

function configuredKey(service: LocalService) {
  try {
    return serviceKey(service);
  } catch {
    return undefined;
  }
}

export function providerIdentity(
  provider: AsrProvider,
  profile?: AsrExecutionProfile,
): string {
  if (provider.kind === "service") {
    return createHash("sha256").update(JSON.stringify([provider, configuredKey(provider)])).digest("hex");
  }
  if (provider.kind === "funasr") {
    return createHash("sha256").update(JSON.stringify([provider, hasNanoLayout(provider)])).digest("hex");
  }
  const { kind, paths, state, ownership } = provider;
  const identity = [kind, ownership, paths, state.kind, state.runtime, state.modelKey, state.revision, state.profile, profile ?? state.executionProfile];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
