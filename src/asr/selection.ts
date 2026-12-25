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

export interface ImportedFileFingerprint {
  size: number;
  mtimeMs: number;
}

export type ImportedFingerprints = Record<string, ImportedFileFingerprint>;

export type ImportedModel = {
  kind: "import";
  directory: string;
  model: string;
  device: "cpu" | "cuda";
  fingerprints?: ImportedFingerprints;
};

export const CT2_CORE_FILES = ["model.bin", "config.json"] as const;
export const CT2_TOKENIZER_FILES = ["tokenizer.json", "vocabulary.json", "vocabulary.txt"] as const;
export const CT2_OPTIONAL_FILES = ["preprocessor_config.json"] as const;
export const CT2_TRACKED_FILES = [
  ...CT2_CORE_FILES,
  ...CT2_TOKENIZER_FILES,
  ...CT2_OPTIONAL_FILES,
] as const;

const CT2_TRACKED_FILE_SET = new Set<string>(CT2_TRACKED_FILES);
const MAX_CONFIG_JSON_BYTES = 1_048_576;
const SENSITIVE_LABEL_PATTERN = /sessdata|bili_jct|dedeuserid|cookie|token|secret|password|api[_-]?key|bearer|authorization/i;
const VALID_MODEL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

export function isValidImportedModelLabel(value: unknown): value is string {
  return typeof value === "string" &&
    VALID_MODEL_LABEL_PATTERN.test(value) &&
    !SENSITIVE_LABEL_PATTERN.test(value);
}

function sanitizeImportedModelLabel(raw: string): string {
  const stripped = raw.replace(/^faster-whisper-/i, "");
  const cleaned = stripped.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|-+$/g, "").slice(0, 64);
  return isValidImportedModelLabel(cleaned) ? cleaned : "custom-ct2";
}

function matchingManagedSpecKey(directory: string): AsrModelKey | undefined {
  if (fs.lstatSync(path.join(directory, "preprocessor_config.json"), { throwIfNoEntry: false })) {
    return undefined;
  }
  const matches = ASR_MODEL_SPECS.filter((spec) =>
    modelFileManifest(spec.key).every((file) => regularFile(path.join(directory, file.name))?.size === file.size),
  );
  return matches.length === 1 ? matches[0].key : undefined;
}

export function inferImportedModelLabel(directory: string): string {
  const normalized = path.resolve(directory);
  const parts = normalized.split(path.sep).filter(Boolean);
  const snapshotsIndex = parts.lastIndexOf("snapshots");
  if (snapshotsIndex >= 1 && snapshotsIndex === parts.length - 2) {
    const repoFolder = parts[snapshotsIndex - 1];
    const match = /^models--(?:(?!--).)+--(.+)$/.exec(repoFolder);
    if (match) return sanitizeImportedModelLabel(match[1]);
  }
  const matchedKey = matchingManagedSpecKey(normalized);
  if (matchedKey) return matchedKey;
  return sanitizeImportedModelLabel(path.basename(normalized));
}

export function inspectCTranslate2Directory(
  directory: string,
  { validateConfig = true }: { validateConfig?: boolean } = {},
): { fingerprints: ImportedFingerprints } | null {
  if (!localPath(directory) || nearestSafeDirectory(directory) !== directory) return null;
  const fingerprints: ImportedFingerprints = {};
  for (const name of CT2_CORE_FILES) {
    const stat = regularFile(path.join(directory, name));
    if (!stat || stat.size <= 0) return null;
    fingerprints[name] = { size: stat.size, mtimeMs: stat.mtimeMs };
  }
  if (validateConfig) {
    if (fingerprints["config.json"].size > MAX_CONFIG_JSON_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(directory, "config.json"), "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    } catch {
      return null;
    }
  }
  let hasTokenizer = false;
  for (const name of [...CT2_TOKENIZER_FILES, ...CT2_OPTIONAL_FILES]) {
    const fullPath = path.join(directory, name);
    const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
    fingerprints[name] = { size: stat.size, mtimeMs: stat.mtimeMs };
    if ((CT2_TOKENIZER_FILES as readonly string[]).includes(name)) hasTokenizer = true;
  }
  if (!hasTokenizer) return null;
  return { fingerprints };
}

export function fingerprintsMatch(
  actual: ImportedFingerprints,
  expected: ImportedFingerprints,
): boolean {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return actualKeys.every((key, index) => {
    if (key !== expectedKeys[index]) return false;
    const current = actual[key];
    const saved = expected[key];
    return current.size === saved.size && current.mtimeMs === saved.mtimeMs;
  });
}

export function verifyImportedModel(
  directory: string,
  fingerprints?: ImportedFingerprints,
): boolean {
  if (fingerprints !== undefined) {
    const inspected = inspectCTranslate2Directory(directory, { validateConfig: false });
    return inspected !== null && fingerprintsMatch(inspected.fingerprints, fingerprints);
  }
  return inspectCTranslate2Directory(directory, { validateConfig: true }) !== null;
}

export function importedAssetVersions(directory: string): Array<string | null> {
  return CT2_TRACKED_FILES.map((name) => {
    try {
      const stat = fs.lstatSync(path.join(directory, name), { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) return "unsafe";
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    } catch {
      return null;
    }
  });
}

function parseFingerprints(value: unknown): ImportedFingerprints | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length < 3 || entries.length > CT2_TRACKED_FILES.length) return undefined;
  const result: ImportedFingerprints = {};
  let hasTokenizer = false;
  for (const [name, entry] of entries) {
    if (!CT2_TRACKED_FILE_SET.has(name) || typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return undefined;
    }
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !("size" in entry) || !("mtimeMs" in entry)) return undefined;
    const { size, mtimeMs } = entry as { size: unknown; mtimeMs: unknown };
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return undefined;
    if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) || mtimeMs < 0) return undefined;
    result[name] = { size, mtimeMs };
    if ((CT2_TOKENIZER_FILES as readonly string[]).includes(name)) hasTokenizer = true;
  }
  if (!result["model.bin"] || !result["config.json"] || !hasTokenizer) return undefined;
  return result;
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
    if (item && typeof item === "object" && !Array.isArray(item) && "kind" in item && item.kind === "import" &&
        "directory" in item && externalDirectory(item.directory, paths.root) && "device" in item && "model" in item) {
      const model = isValidImportedModelLabel(item.model) ? item.model : undefined;
      const device = resolveDevicePreference(item.device);
      let fingerprints: ImportedFingerprints | undefined;
      if ("fingerprints" in item && item.fingerprints !== undefined) {
        fingerprints = parseFingerprints(item.fingerprints);
        if (!fingerprints) return { kind: "invalid" };
      }
      if (model && (device === "cpu" || device === "cuda")) {
        return {
          kind: "import",
          directory: item.directory,
          model,
          device,
          ...(fingerprints && { fingerprints }),
        };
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
