import { createHash } from "node:crypto";
import type { AsrLimitation } from "./limitations.js";
import type { RecognitionRange } from "./whisper.js";
import {
  buildLocalAsrSummary, deriveAsrPaths, readAsrState, ASR_PINNED_RUNTIME,
  ASR_CPU_EXECUTION_PROFILE, ASR_CUDA_EXECUTION_PROFILE, RETIRED_FUNASR_GUIDANCE_EN, RETIRED_FUNASR_GUIDANCE_ZH,
  type LocalAsrSummary, type AsrExecutionProfile, type AsrPaths, type AsrState,
} from "./state.js";
import {
  hasRuntime, importedAssetVersions, readSelection, verifyImportedModel,
  type ImportedFingerprints, type ImportedModel, type RetiredSelection,
} from "./selection.js";
import { serviceKey, type LocalService } from "./service-config.js";

export type AsrProvider = WhisperProvider | LocalService | RetiredSelection;
export type AsrBiasingCapability = "initial_prompt" | "prompt" | "hotwords" | "none";

export interface WhisperProvider {
  kind: "faster-whisper";
  ownership?: "imported";
  fingerprints?: ImportedFingerprints;
  paths: AsrPaths;
  state: AsrState;
}

export type AsrProvenance = {
  provider: "local_service";
  ownership: "user";
  model: string;
  timing: "speech_segment" | "untimed";
  active_speech_seconds?: number;
  limitations?: readonly AsrLimitation[];
} | {
  provider: "faster-whisper";
  coverage?: RecognitionRange;
  processed_seconds?: number;
  active_speech_seconds?: number;
  limitations?: readonly AsrLimitation[];
  model_reused?: boolean;
  ownership?: "imported";
  model: string;
  device: AsrExecutionProfile["device"];
  timing: "speech_segment";
};

export function providerBiasingCapability(provider: AsrProvider): AsrBiasingCapability {
  switch (provider.kind) {
    case "faster-whisper":
      return "initial_prompt";
    case "service":
      return "prompt";
    case "retired_funasr":
      return "none";
    default: {
      const _exhaustive: never = provider;
      void _exhaustive;
      return "none";
    }
  }
}

function importedState({ model, directory, device, fingerprints }: ImportedModel, paths: AsrPaths): AsrState {
  try {
    if (!verifyImportedModel(directory, fingerprints) || !hasRuntime(paths.venv)) return { kind: "incomplete" };
  } catch {
    return { kind: "incomplete" };
  }
  return {
    kind: "ready",
    importedModel: model,
    runtime: ASR_PINNED_RUNTIME,
    deviceReadiness: "ready",
    migrationStatus: "completed",
    executionProfile: device === "cpu" ? ASR_CPU_EXECUTION_PROFILE : ASR_CUDA_EXECUTION_PROFILE,
  };
}

export function readAsrProvider(
  paths = deriveAsrPaths(),
  readState: (file: string) => AsrState = readAsrState,
): AsrProvider {
  const selected = readSelection(paths);
  if (!selected) {
    const state = readState(paths.stateFile);
    if (state.retiredProvider === "funasr") return { kind: "retired_funasr" };
    return { kind: "faster-whisper", paths, state };
  }
  if (selected.kind === "service" || selected.kind === "retired_funasr") return selected;
  if (selected.kind === "invalid") {
    return { kind: "faster-whisper", paths, state: { kind: "incomplete" } };
  }
  return {
    kind: "faster-whisper",
    ownership: "imported",
    ...(selected.fingerprints && { fingerprints: selected.fingerprints }),
    paths: { ...paths, model: selected.directory },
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
  if (provider.kind === "retired_funasr") {
    return {
      retired_provider: "funasr", status: "incomplete", model: null, device: null, compute_type: null,
      device_readiness: "not_ready", migration_status: null, failure_category: null,
      guidance_en: RETIRED_FUNASR_GUIDANCE_EN, guidance_zh: RETIRED_FUNASR_GUIDANCE_ZH,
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
  if (provider.kind === "retired_funasr") {
    return createHash("sha256").update("retired_funasr").digest("hex");
  }
  const { kind, paths, state, ownership, fingerprints } = provider;
  const assets = ownership ? importedAssetVersions(paths.model) : undefined;
  const identity = [
    kind, ownership, paths, assets, fingerprints, state.kind, state.runtime,
    state.importedModel ?? state.modelKey, state.revision, profile ?? state.executionProfile,
  ];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
