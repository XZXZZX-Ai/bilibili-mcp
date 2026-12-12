import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { throwIfAborted } from "../security/operation-context.js";
import { ASR_TEMP_PREFIX, cleanupAsrTempDir, createAsrTempDir, runNano } from "./transcription.js";
import { readAsrProvider } from "./provider.js";
import { modelFileManifest } from "./model-manifest.js";
import { transcribeService } from "./service.js";
import { parseService, type LocalService } from "./service-config.js";
import { probeAudio, acquireAsrInstallLock, installImportRuntime, verifyInstalledDeviceReadiness } from "./installer.js";
import {
  ASR_MODEL_SPECS, deriveAsrPaths, readAsrState, writeAsrState, type AsrDevicePreference, type AsrModelKey,
} from "./state.js";
import { activateManaged, externalDirectory, hasRuntime, regularFile, saveSelection, verifyNano, verifyWeights, type NanoEnvironment } from "./selection.js";

export async function discoverModels(directory?: string, signal?: AbortSignal) {
  const results: { directory: string; model: AsrModelKey }[] = [];
  const hub = path.join(os.homedir(), ".cache", "huggingface", "hub");
  const root = deriveAsrPaths().root;
  if (directory !== undefined && !externalDirectory(directory, root)) return results;
  for (const { repository, key, revision } of ASR_MODEL_SPECS) {
    const candidate = directory === undefined
      ? path.join(hub, "models--" + repository.replace("/", "--"), "snapshots", revision)
      : path.resolve(directory);
    if (!externalDirectory(candidate, root)) continue;
    try {
      if (await verifyWeights(candidate, key, signal)) results.push({ model: key, directory: candidate });
    } catch {
      throwIfAborted(signal);
      continue;
    }
  }
  return results;
}

export async function importModel(directory: string, preference: AsrDevicePreference, install = false, signal?: AbortSignal) {
  const [item] = await discoverModels(directory, signal);
  if (!item) throw new Error("不是支持的完整 faster-whisper 模型，或路径不安全。");
  const paths = deriveAsrPaths();
  if (!hasRuntime(paths.venv)) {
    if (!install) throw new Error("请先安装本地运行环境。");
    await installImportRuntime(paths, undefined, signal);
  }
  const { executionProfile } = await verifyInstalledDeviceReadiness(
    { venv: paths.venv, model: item.directory }, preference, signal,
  );
  throwIfAborted(signal);
  saveSelection({ kind: "import", ...item, device: executionProfile.device });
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

async function probeNano(config: NanoEnvironment, signal?: AbortSignal) {
  if (!await verifyNano(config, signal).catch(() => false)) throw new Error("FunASR 原始权重或解释器不匹配。");
  const scratch = await createAsrTempDir(ASR_TEMP_PREFIX);
  try {
    await runNano(config, path.join(scratch, "probe"), { timeoutMs: 180_000, signal }, true);
  } catch {
    throw new Error("FunASR 试跑失败。请检查 Python 环境、依赖和设备。");
  } finally {
    await cleanupAsrTempDir(scratch);
  }
}

export async function connectNano(config: NanoEnvironment, signal?: AbortSignal) {
  await probeNano(config, signal);
  throwIfAborted(signal);
  saveSelection(config);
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
    if (provider.kind === "funasr") return probeNano(provider, signal);
    const { state } = provider;
    if (state.kind !== "ready" || !state.modelKey || (!managed && !state.executionProfile) ||
        !await verifyWeights(provider.paths.model, state.modelKey, signal)) {
      throw new Error("模型或环境不完整。");
    }
    const device = preference ?? state.executionProfile?.device ?? "auto";
    const result = await verifyInstalledDeviceReadiness(provider.paths, device, signal, undefined, state.profile);
    throwIfAborted(signal);
    if (!managed) return;
    activateManaged(paths, () => {
      if (state.executionProfile?.device !== result.executionProfile.device) {
        writeAsrState(paths.stateFile, state.modelKey, { ...result, profile: state.profile });
      }
    });
  } finally {
    release?.();
  }
}
