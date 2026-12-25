import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { throwIfAborted } from "../security/operation-context.js";
import { readAsrProvider } from "./provider.js";
import { modelFileManifest } from "./model-manifest.js";
import { nearestSafeDirectory } from "./model-download.js";
import { transcribeService } from "./service.js";
import { parseService, type LocalService } from "./service-config.js";
import { probeAudio, acquireAsrInstallLock, installImportRuntime, verifyInstalledDeviceReadiness } from "./installer.js";
import {
  ASR_MODEL_SPECS, deriveAsrPaths, readAsrState, RETIRED_FUNASR_GUIDANCE_EN, RETIRED_FUNASR_GUIDANCE_ZH,
  writeAsrState, type AsrDevicePreference, type AsrModelKey,
} from "./state.js";
import {
  activateManaged, externalDirectory, fingerprintsMatch, hasRuntime, inferImportedModelLabel,
  inspectCTranslate2Directory, localPath, regularFile, saveSelection, verifyImportedModel, verifyWeights,
} from "./selection.js";

const MAX_DISCOVERY_REPOS = 64;
const MAX_DISCOVERY_SNAPSHOTS_PER_REPO = 16;

export async function discoverModels(directory?: string, signal?: AbortSignal) {
  throwIfAborted(signal);
  const results: { directory: string; model: string }[] = [];
  const root = deriveAsrPaths().root;
  if (directory !== undefined) {
    const candidate = path.resolve(directory);
    if (!externalDirectory(candidate, root)) return results;
    if (inspectCTranslate2Directory(candidate)) {
      results.push({ model: inferImportedModelLabel(candidate), directory: candidate });
    }
    return results;
  }

  const hub = path.join(os.homedir(), ".cache", "huggingface", "hub");
  if (!localPath(hub) || nearestSafeDirectory(hub) !== hub) return results;

  const seen = new Set<string>();
  const addCandidate = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved) || !externalDirectory(resolved, root)) return;
    if (inspectCTranslate2Directory(resolved)) {
      seen.add(resolved);
      results.push({ model: inferImportedModelLabel(resolved), directory: resolved });
    }
  };

  const preferredRepos = ASR_MODEL_SPECS.map((spec) => "models--" + spec.repository.replace("/", "--"));
  let hubEntries: string[];
  try {
    hubEntries = fs.readdirSync(hub).filter((name) => name.startsWith("models--"));
  } catch {
    return results;
  }
  const orderedRepos = [
    ...preferredRepos.filter((name) => hubEntries.includes(name)),
    ...hubEntries.filter((name) => !preferredRepos.includes(name)).sort(),
  ].slice(0, MAX_DISCOVERY_REPOS);

  for (const repoDir of orderedRepos) {
    throwIfAborted(signal);
    const snapshotsDir = path.join(hub, repoDir, "snapshots");
    if (nearestSafeDirectory(snapshotsDir) !== snapshotsDir) continue;
    let snapshots: string[];
    try {
      snapshots = fs.readdirSync(snapshotsDir).sort().slice(0, MAX_DISCOVERY_SNAPSHOTS_PER_REPO);
    } catch {
      continue;
    }
    for (const snapshot of snapshots) {
      throwIfAborted(signal);
      addCandidate(path.join(snapshotsDir, snapshot));
    }
  }
  return results;
}

export async function importModel(directory: string, preference: AsrDevicePreference, install = false, signal?: AbortSignal) {
  const [item] = await discoverModels(directory, signal);
  const before = item ? inspectCTranslate2Directory(item.directory) : null;
  if (!item || !before) throw new Error("不是支持的完整 faster-whisper CTranslate2 模型，或路径不安全。");
  const paths = deriveAsrPaths();
  if (!hasRuntime(paths.venv)) {
    if (!install) throw new Error("请先安装本地运行环境。");
    await installImportRuntime(paths, undefined, signal);
  }
  const { executionProfile } = await verifyInstalledDeviceReadiness(
    { venv: paths.venv, model: item.directory }, preference, signal,
  );
  throwIfAborted(signal);
  const after = inspectCTranslate2Directory(item.directory, { validateConfig: false });
  if (!after || !fingerprintsMatch(after.fingerprints, before.fingerprints)) {
    throw new Error("导入期间模型文件发生变化，请重新导入。");
  }
  saveSelection({
    kind: "import",
    directory: item.directory,
    model: item.model,
    device: executionProfile.device,
    fingerprints: after.fingerprints,
  });
}

export function unlinkProvider() {
  saveSelection(undefined);
}

export async function removeManagedModel(confirmed: AsrModelKey, signal?: AbortSignal) {
  const paths = deriveAsrPaths();
  const release = acquireAsrInstallLock(paths.root);
  try {
    const state = readAsrState(paths.stateFile);
    if (state.kind !== "ready" || state.modelKey !== confirmed ||
        !await verifyWeights(paths.model, confirmed, signal)) {
      throw new Error("托管模型与确认内容不符，已取消移除。");
    }
    const files = modelFileManifest(confirmed).map(({ name }) => path.join(paths.model, name));
    if (files.some((file) => regularFile(file)?.nlink !== 1) ||
        regularFile(paths.stateFile)?.nlink !== 1) {
      throw new Error("模型包含共享文件，已取消移除。");
    }
    fs.unlinkSync(paths.stateFile);
    for (const file of files) fs.unlinkSync(file);
  } finally {
    release();
  }
}

async function probeService(service: LocalService, signal?: AbortSignal) {
  await transcribeService(service, probeAudio(), 1, { timeoutMs: 60_000, signal });
}

export async function connectService(config: LocalService, signal?: AbortSignal) {
  const service = parseService(config);
  if (!service) throw new Error("请输入支持的本机回环地址和模型标识。");
  await probeService(service, signal);
  throwIfAborted(signal);
  saveSelection(service);
}

export async function testProvider(managed = false, signal?: AbortSignal, preference?: AsrDevicePreference) {
  const paths = deriveAsrPaths();
  const release = managed ? acquireAsrInstallLock(paths.root) : undefined;
  try {
    const provider = managed
      ? { kind: "faster-whisper" as const, paths, state: readAsrState(paths.stateFile) }
      : readAsrProvider(paths);
    if (provider.kind === "service") return probeService(provider, signal);
    if (provider.kind === "retired_funasr") {
      throw new Error(`${RETIRED_FUNASR_GUIDANCE_ZH} ${RETIRED_FUNASR_GUIDANCE_EN}`);
    }
    const { state } = provider;
    if (provider.ownership === "imported") {
      if (state.kind !== "ready" || !state.importedModel || !state.executionProfile ||
          !verifyImportedModel(provider.paths.model, provider.fingerprints)) {
        throw new Error("模型或环境不完整。");
      }
      const device = preference ?? state.executionProfile.device;
      const result = await verifyInstalledDeviceReadiness(provider.paths, device, signal);
      throwIfAborted(signal);
      if (!provider.fingerprints) {
        const inspected = inspectCTranslate2Directory(provider.paths.model, { validateConfig: false });
        if (inspected) {
          saveSelection({
            kind: "import",
            directory: provider.paths.model,
            model: state.importedModel,
            device: result.executionProfile.device,
            fingerprints: inspected.fingerprints,
          }, paths);
        }
      }
      return;
    }
    if (state.kind !== "ready" || !state.modelKey || (!managed && !state.executionProfile) ||
        !await verifyWeights(provider.paths.model, state.modelKey, signal)) {
      throw new Error("模型或环境不完整。");
    }
    const device = preference ?? state.executionProfile?.device ?? "auto";
    const result = await verifyInstalledDeviceReadiness(provider.paths, device, signal);
    throwIfAborted(signal);
    if (!managed) return;
    activateManaged(paths, () => {
      if (state.executionProfile?.device !== result.executionProfile.device) {
        writeAsrState(paths.stateFile, state.modelKey, result);
      }
    });
  } finally {
    release?.();
  }
}
