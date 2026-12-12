import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASR_TEMP_PREFIX, cleanupAsrTempDir, createAsrTempDir, runNano } from "./transcription.js";
import { readAsrProvider } from "./provider.js";
import { modelFileManifest } from "./model-manifest.js";
import { transcribeService } from "./service.js";
import { parseService, type LocalService } from "./service-config.js";
import { probeAudio, acquireAsrInstallLock, installImportRuntime, verifyInstalledDeviceReadiness } from "./installer.js";
import {
  ASR_MODEL_SPECS, deriveAsrPaths, readAsrState, type AsrDevicePreference, type AsrModelKey,
} from "./state.js";
import { externalDirectory, hasRuntime, regularFile, saveSelection, verifyNano, verifyWeights, type NanoEnvironment } from "./selection.js";

export async function discoverModels(directory?: string) {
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
      if (await verifyWeights(candidate, key)) results.push({ model: key, directory: candidate });
    } catch {
      continue;
    }
  }
  return results;
}

export async function importModel(directory: string, preference: AsrDevicePreference, install = false) {
  const [item] = await discoverModels(directory);
  if (!item) throw new Error("不是支持的完整 faster-whisper 模型，或路径不安全。");
  const paths = deriveAsrPaths();
  if (!hasRuntime(paths.venv)) {
    if (!install) throw new Error("请先安装本地运行环境。");
    await installImportRuntime(paths);
  }
  const { executionProfile } = await verifyInstalledDeviceReadiness(
    { venv: paths.venv, model: item.directory }, preference,
  );
  saveSelection({ kind: "import", ...item, device: executionProfile.device });
}

export function unlinkProvider() {
  saveSelection(undefined);
}

export async function removeManagedModel(confirmed: AsrModelKey) {
  const paths = deriveAsrPaths();
  const release = acquireAsrInstallLock(paths.root);
  try {
    const state = readAsrState(paths.stateFile);
    if (state.kind !== "ready" || state.modelKey !== confirmed ||
        !await verifyWeights(paths.model, confirmed)) {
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

async function probeNano(config: NanoEnvironment) {
  if (!await verifyNano(config).catch(() => false)) throw new Error("FunASR 原始权重或解释器不匹配。");
  const scratch = await createAsrTempDir(ASR_TEMP_PREFIX);
  try {
    await runNano(config, path.join(scratch, "probe"), { timeoutMs: 180_000 }, true);
  } catch {
    throw new Error("FunASR 试跑失败。请检查 Python 环境、依赖和设备。");
  } finally {
    await cleanupAsrTempDir(scratch);
  }
}

export async function connectNano(config: NanoEnvironment) {
  await probeNano(config);
  saveSelection(config);
}

async function probeService(service: LocalService) {
  await transcribeService(service, probeAudio(), 1, { timeoutMs: 60_000 });
}

export async function connectService(config: LocalService) {
  const service = parseService(config);
  if (!service) throw new Error("请输入支持的本机回环地址和模型标识。");
  await probeService(service);
  saveSelection(service);
}

export async function testProvider(managed = false) {
  const paths = deriveAsrPaths();
  const provider = managed
    ? { kind: "faster-whisper" as const, paths, state: readAsrState(paths.stateFile) }
    : readAsrProvider(paths);
  if (provider.kind === "service") return probeService(provider);
  if (provider.kind === "funasr") return probeNano(provider);
  const { state } = provider;
  if (state.kind !== "ready" || !state.modelKey || !state.executionProfile ||
      !await verifyWeights(provider.paths.model, state.modelKey)) {
    throw new Error("模型或环境不完整。");
  }
  await verifyInstalledDeviceReadiness(provider.paths, state.executionProfile.device);
  if (managed) unlinkProvider();
}
