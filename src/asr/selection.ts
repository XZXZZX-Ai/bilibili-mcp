import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { nearestSafeDirectory, matchesManifest } from "./model-download.js";
import { modelFileManifest } from "./model-manifest.js";
import {
  ASR_MODEL_SPECS, deriveAsrPaths, resolveDevicePreference, venvPythonExe,
  type AsrModelKey, type AsrPaths,
} from "./state.js";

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
    if (!await matchesManifest(path.join(directory, file.name), file, signal)) return false;
  }
  return true;
}

function selectionFile(paths: AsrPaths) {
  const file = paths.root + ".local.json";
  if (nearestSafeDirectory(path.dirname(file)) === null) throw new Error("本机转录配置目录不安全。");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384)) {
    throw new Error("本机转录配置文件不安全。");
  }
  return file;
}

export function readSelection(paths: AsrPaths): ImportedModel | { kind: "invalid" } | undefined {
  try {
    const file = selectionFile(paths);
    if (!fs.existsSync(file)) return undefined;
    const item: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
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

export function saveSelection(selection: ImportedModel | undefined, paths = deriveAsrPaths()): void {
  const file = selectionFile(paths);
  if (!selection) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temp = file + "." + randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, JSON.stringify(selection), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
