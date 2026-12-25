import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { nearestSafeDirectory, matchesManifest } from "./model-download.js";
import { parseService, type LocalService } from "./service-config.js";
import type { AsrPreset } from "./policy.js";
import { modelFileManifest } from "./model-manifest.js";
import {
  ASR_MODEL_SPECS, deriveAsrPaths, isRetiredFunAsrRecord, resolveDevicePreference, venvPythonExe,
  type AsrModelKey, type AsrPaths,
} from "./state.js";

export type RetiredSelection = {
  kind: "retired_funasr";
};

export type ImportedModel = {
  kind: "import";
  directory: string;
  model: AsrModelKey;
  device: "cpu" | "cuda";
};

export function localPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && path.isAbsolute(value) &&
    !/[\x00-\x1f]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value) &&
    (process.platform !== "win32" || /^[A-Za-z]:[\\/][^:]*$/.test(value));
}

export function externalDirectory(directory: unknown, root: string): directory is string {
  if (!localPath(directory)) return false;
  const relative = path.relative(root, directory);
  return relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
}

export function regularFile(file: string): fs.Stats | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && !stat.isSymbolicLink() ? stat : undefined;
}

export function hasRuntime(venv: string): boolean {
  const python = venvPythonExe(venv);
  return nearestSafeDirectory(path.dirname(python)) === path.dirname(python) && !!regularFile(python);
}

export function hasLayout(directory: string, model: AsrModelKey): boolean {
  return localPath(directory) && nearestSafeDirectory(directory) === directory &&
    !fs.lstatSync(path.join(directory, "preprocessor_config.json"), { throwIfNoEntry: false }) &&
    modelFileManifest(model).every((file) => regularFile(path.join(directory, file.name))?.size === file.size);
}

export async function verifyWeights(directory: string, model: AsrModelKey, signal?: AbortSignal) {
  if (!hasLayout(directory, model)) return false;
  for (const file of modelFileManifest(model)) {
    if (!await matchesManifest(path.join(directory, file.name), file, signal, true)) return false;
  }
  return true;
}

function configFile(paths: AsrPaths, name: "local" | "policy", writing = false) {
  const file = paths.root + "." + name + ".json";
  if (nearestSafeDirectory(path.dirname(file)) === null) throw new Error("本机转录配置目录不安全。");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384)) {
    throw new Error("本机转录配置文件不安全。");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && (stat || writing)) {
    for (const item of [stat, fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })]) {
      if (item && (item.uid !== uid || (item.mode & 0o022))) throw new Error("本机转录配置权限不安全。");
    }
  }
  return file;
}

export function readSelection(paths: AsrPaths): ImportedModel | LocalService | RetiredSelection | { kind: "invalid" } | undefined {
  try {
    const file = configFile(paths, "local");
    if (!fs.existsSync(file)) return undefined;
    const item: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const service = parseService(item);
    if (service) return service;
    if (isRetiredFunAsrRecord(item)) {
      return { kind: "retired_funasr" };
    }
    if (item && typeof item === "object" && "kind" in item && item.kind === "import" &&
        "directory" in item && externalDirectory(item.directory, paths.root) && "device" in item && "model" in item) {
      const model = ASR_MODEL_SPECS.find((spec) => spec.key === item.model)?.key;
      const device = resolveDevicePreference(item.device);
      if (model && (device === "cpu" || device === "cuda")) {
        return { kind: "import", directory: item.directory, model, device };
      }
    }
  } catch {
    return { kind: "invalid" };
  }
  return { kind: "invalid" };
}

export function activateManaged(paths: AsrPaths, publish: () => void): void {
  const file = configFile(paths, "local");
  if (!fs.existsSync(file)) return publish();
  const backup = file + ".backup-" + randomUUID();
  fs.renameSync(file, backup);
  try {
    publish();
  } catch (error) {
    fs.copyFileSync(backup, file, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(backup);
    throw error;
  }
  try { fs.unlinkSync(backup); } catch { /* An inactive backup cannot undo a successful switch. */ }
}

export function saveSelection(selection: ImportedModel | LocalService | undefined, paths = deriveAsrPaths()): void {
  const file = configFile(paths, "local", selection !== undefined);
  if (!selection) {
    fs.rmSync(file, { force: true });
    return;
  }
  writeSetting(file, selection);
}

export function readPreset(paths = deriveAsrPaths()): AsrPreset {
  try {
    const file = configFile(paths, "policy");
    if (!fs.existsSync(file)) return "on-demand";
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return value === "smart" || value === "local-first" ? "smart" : "on-demand";
  } catch {
    return "on-demand";
  }
}

export function savePreset(preset: AsrPreset, paths = deriveAsrPaths()): void {
  if (preset !== "on-demand" && preset !== "smart") {
    throw new Error("未知模式。");
  }
  writeSetting(configFile(paths, "policy", true), preset);
}

function writeSetting(file: string, value: unknown): void {
  const temp = file + "." + randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
