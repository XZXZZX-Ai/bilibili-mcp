import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { createAbortError, linkAbortSignal, throwIfAborted } from "../security/operation-context.js";
import {
  downloadModel as downloadVerifiedModel,
  downloadPortablePython,
  modelDownloadBudget,
  nearestSafeDirectory,
  parseNoProxySubnets,
} from "./model-download.js";
import { activateManaged, regularFile, verifyWeights } from "./selection.js";
import { modelFileManifest } from "./model-manifest.js";
import {
  ASR_CUDA_EXECUTION_PROFILE,
  ASR_CPU_EXECUTION_PROFILE,
  ASR_FAILURE_CATEGORIES,
  ASR_PINNED_CTRANSLATE2,
  ASR_PINNED_PYAV,
  ASR_PINNED_RUNTIME,
  ASR_PYAV_MAX_MAJOR_EXCLUSIVE,
  ASR_PYAV_MIN_MAJOR,
  deriveAsrPaths,
  readAsrState,
  resolveDevicePreference,
  resolveExecutionProfile,
  resolveModelSpec,
  type AsrExecutionProfile,
  type AsrDevicePreference,
  type AsrFailureCategory,
  type AsrModelKey,
  type AsrState,
  type AsrModelSpec,
  type AsrPaths,
  writeAsrState,
} from "./state.js";

export const PYTHON_MIN_MAJOR = 3;
export const PYTHON_MIN_MINOR = 9;
export const COMPUTE_TYPE = ASR_CPU_EXECUTION_PROFILE.computeType;
export const DEVICE = ASR_CPU_EXECUTION_PROFILE.device;
const ASR_READINESS_EXIT_CODES: Record<AsrFailureCategory, number> = {
  no_nvidia_gpu: 20,
  cuda_runtime_missing: 21,
  runtime_version_mismatch: 22,
  model_probe_failed: 23,
};
const DIAG_MAX = 2000;
const MAX_INSTALLER_OUTPUT_BYTES = 64 * 1024;
const MAX_MODEL_FILES = 10_000;
const MODEL_BUDGET_MULTIPLIER = 1.5;
const MODEL_BUDGET_OVERHEAD_BYTES = 64 * 1024 * 1024;
const VENV_RUNTIME_BUDGET_BYTES = 512 * 1024 * 1024;
const MANDARIN_WHEELS = ["--only-binary=:all:", "--no-cache-dir", "--no-compile", "av==18.1.0", "numpy==2.5.2", "onnxruntime==1.29.0"];
export const supportsMandarin = process.platform === "win32" && process.arch === "x64";
const systemTar = path.join(process.env.SystemRoot ?? "", "System32", "tar.exe");

export function detectedNvidia(): boolean {
  if (!supportsMandarin || !path.isAbsolute(systemTar)) return false;
  const file = path.join(path.dirname(systemTar), "nvidia-smi.exe");
  if (!fs.existsSync(file)) return false;
  const probe = spawnSync(file, ["--query-gpu=name", "--format=csv,noheader"], {
    env: { ...buildAsrChildEnv(process.env), ProgramFiles: process.env.ProgramFiles },
    windowsHide: true, timeout: 2_000, maxBuffer: 4096, encoding: "utf8",
  });
  return probe.status === 0 && /\bNVIDIA\b/i.test(probe.stdout);
}
const PYTHON_PREFLIGHT_TIMEOUT_MS = 5_000;
const INSTALL_OWNER = /^\.setup-owner-([1-9]\d{0,9})$/;

export function acquireAsrInstallLock(root: string): () => void {
  if (nearestSafeDirectory(root) === null) throw new Error("ASR installation path is unsafe");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const busy = "另一个 ASR 安装正在使用此目录，请等它结束后重试。";
  const ownMarker = path.join(root, `.setup-owner-${process.pid}`);
  try {
    fs.writeFileSync(ownMarker, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error(busy);
    throw error;
  }
  const release = () => fs.rmSync(ownMarker, { force: true });
  try {
    for (const name of fs.readdirSync(root)) {
      const owner = INSTALL_OWNER.exec(name);
      if (owner === null || Number(owner[1]) === process.pid) continue;
      try {
        process.kill(Number(owner[1]), 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") {
          fs.rmSync(path.join(root, name), { force: true });
          continue;
        }
      }
      throw new Error(busy);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export interface PythonCommand {
  executable: string;
  prefixArgs: string[];
}

export class AsrReadinessError extends Error {
  constructor(
    readonly category: AsrFailureCategory,
    readonly device?: AsrExecutionProfile["device"],
    readonly gpuFailureCategory?: AsrFailureCategory,
    readonly allowFallback = true,
  ) {
    super(`ASR device readiness failed (${category})`);
    this.name = "AsrReadinessError";
  }
}

function toPythonArgs(cmd: PythonCommand, ...extra: string[]): string[] {
  return [...cmd.prefixArgs, "-I", ...extra];
}

const ASR_CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NO_COLOR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CUDA_PATH",
  "LD_LIBRARY_PATH",
]);

function buildAsrBaseEnv(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_NO_INPUT: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
  };
  for (const [key, value] of Object.entries(source)) {
    const normalized = key.toUpperCase();
    if (
      value !== undefined &&
      ASR_CHILD_ENV_ALLOWLIST.has(normalized)
    ) {
      env[normalized] = value;
    }
  }
  return env;
}

export function buildAsrChildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...buildAsrBaseEnv(source), HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" };
}

export function buildAsrInstallEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...buildAsrBaseEnv(source),
    PIP_CONFIG_FILE: process.platform === "win32" ? "nul" : os.devNull,
  };
  const overrides = new Map(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]));
  for (const key of ["PIP_INDEX_URL", "HF_ENDPOINT", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    const value = (source[key.toLowerCase()] ?? source[key] ?? overrides.get(key))?.trim();
    if (!value) continue;
    if (key === "NO_PROXY") {
      parseNoProxySubnets(value);
    } else {
      const mirror = key === "HF_ENDPOINT" || key === "PIP_INDEX_URL";
      const url = URL.canParse(value) ? new URL(value) : undefined;
      const validSyntax = /^https?:\/\/[^/?#]/i.test(value) && !/[\u0000-\u0020\\\u007f]/.test(value);
      if (url === undefined || !validSyntax ||
          (mirror && (url.protocol !== "https:" || url.username || url.password))) {
        throw new Error(mirror
          ? `${key} must be a valid HTTPS URL without credentials`
          : `${key} must be a valid HTTP or HTTPS proxy URL`);
      }
    }
    env[key] = value;
  }
  return env;
}

function inferProcessTimeout(args: string[]): number {
  const joined = args.join("\n");
  if (args.includes("--version")) return 15_000;
  if (joined.includes("WhisperModel")) return 15 * 60 * 1_000;
  if (args.includes("venv")) return 5 * 60 * 1_000;
  if (args.includes("pip")) return 15 * 60 * 1_000;
  return 5 * 60 * 1_000;
}

function terminateProcessTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        {
          env: buildAsrChildEnv(process.env),
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        },
      );
      killer.unref();
      child.kill("SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Fall through to the direct child.
    }
  }
  child.kill("SIGKILL");
}

function execFile(
  file: string,
  args: string[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = buildAsrChildEnv(process.env),
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (process.platform === "win32" && args.includes("--version")) {
      env.PYTHON_MANAGER_AUTOMATIC_INSTALL = "0";
    }
    const child = spawn(file, args, {
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      terminateProcessTree(child);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    timeout = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, inferProcessTimeout(args));

    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_INSTALLER_OUTPUT_BYTES) {
        overflowed = true;
        terminateProcessTree(child);
        return;
      }
      stdout = (stdout + chunk.toString("utf8")).slice(-DIAG_MAX);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_INSTALLER_OUTPUT_BYTES) {
        overflowed = true;
        terminateProcessTree(child);
        return;
      }
      stderr = (stderr + chunk.toString("utf8")).slice(-DIAG_MAX);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error("ASR installer subprocess exceeded its time limit"));
        return;
      }
      if (overflowed) {
        reject(new Error("ASR installer subprocess output exceeded its limit"));
        return;
      }
      resolve({ code, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

function defaultCandidates(): PythonCommand[] {
  const list: PythonCommand[] = [
    { executable: "python3", prefixArgs: [] },
    { executable: "python", prefixArgs: [] },
  ];
  if (process.platform === "win32") {
    list.unshift({ executable: "py", prefixArgs: ["-3"] });
  }
  return list;
}

export async function discoverPython(
  spawnFn: typeof execFile = execFile,
  envOverride?: string,
  candidates: PythonCommand[] = defaultCandidates(),
): Promise<PythonCommand> {
  if (envOverride && envOverride.trim().length > 0) {
    const exe = envOverride.trim();
    const result = await spawnFn(exe, ["-I", "--version"]);
    if (result.code !== 0) {
      throw new Error(
        `BILIBILI_ASR_PYTHON is set but failed to start: ${result.stderr.slice(0, 200)}`,
      );
    }
    const versionOutput = (result.stdout + result.stderr).trim();
    const match = versionOutput.match(/Python\s+(\d+)\.(\d+)/);
    if (!match) {
      throw new Error(
        `BILIBILI_ASR_PYTHON is set but does not appear to be Python: ${versionOutput.slice(0, 200)}`,
      );
    }
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    if (major < PYTHON_MIN_MAJOR || (major === PYTHON_MIN_MAJOR && minor < PYTHON_MIN_MINOR)) {
      throw new Error(
        `BILIBILI_ASR_PYTHON is Python ${major}.${minor}; Python ${PYTHON_MIN_MAJOR}.${PYTHON_MIN_MINOR}+ required`,
      );
    }
    return { executable: exe, prefixArgs: [] };
  }

  for (const candidate of candidates) {
    try {
      const fullArgs = toPythonArgs(candidate, "--version");
      const result = await spawnFn(candidate.executable, fullArgs);
      if (result.code === 0) {
        const versionOutput = (result.stdout + result.stderr).trim();
        const match = versionOutput.match(/Python\s+(\d+)\.(\d+)/);
        if (match) {
          const major = parseInt(match[1], 10);
          const minor = parseInt(match[2], 10);
          if (major >= PYTHON_MIN_MAJOR && (major > PYTHON_MIN_MAJOR || minor >= PYTHON_MIN_MINOR)) {
            return candidate;
          }
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
    }
  }

  throw new Error(
    `Python ${PYTHON_MIN_MAJOR}.${PYTHON_MIN_MINOR}+ not found. Install Python or set BILIBILI_ASR_PYTHON environment variable.`,
  );
}

function pythonCommandForVenv(venvPath: string): PythonCommand {
  const binDir = path.join(venvPath, process.platform === "win32" ? "Scripts" : "bin");
  return {
    executable: path.join(binDir, process.platform === "win32" ? "python.exe" : "python"),
    prefixArgs: [],
  };
}

export async function createVenv(
  python: PythonCommand,
  venvPath: string,
  spawnFn: typeof execFile = execFile,
  mkdirSyncFn: typeof fs.mkdirSync = fs.mkdirSync,
): Promise<PythonCommand> {
  mkdirSyncFn(path.dirname(venvPath), { recursive: true, mode: 0o700 });

  const result = await spawnFn(
    python.executable,
    toPythonArgs(python, "-m", "venv", "--copies", venvPath),
  );
  if (result.code !== 0) {
    throw new Error(`venv creation failed: ${result.stderr.slice(0, 500)}`);
  }

  return pythonCommandForVenv(venvPath);
}

export async function installRuntime(
  venvPython: PythonCommand,
  spawnFn: typeof execFile = execFile,
  { env = process.env, signal, onStage }: InstallRuntimeOptions = {},
): Promise<void> {
  return installRuntimeFromSources(venvPython, spawnFn, { env: buildAsrInstallEnv(env), signal, onStage });
}

interface InstallRuntimeOptions {
  pinnedWheels?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStage?: (stage: string) => void;
}

async function installRuntimeFromSources(
  venvPython: PythonCommand,
  spawnFn: typeof execFile,
  { env, signal, onStage: logStage, pinnedWheels }: InstallRuntimeOptions & { env: NodeJS.ProcessEnv },
): Promise<void> {
  const indices = [
    { name: "Custom PIP_INDEX_URL", url: env.PIP_INDEX_URL },
    { name: "清华 TUNA", url: "https://pypi.tuna.tsinghua.edu.cn/simple" },
    { name: "阿里云", url: "https://mirrors.aliyun.com/pypi/simple/" },
    { name: "PyPI", url: "https://pypi.org/simple" },
  ];
  for (const { name, url } of indices) {
    if (url === undefined) continue;
    throwIfAborted(signal);
    try {
      const result = await spawnFn(venvPython.executable, toPythonArgs(
        venvPython, "-m", "pip", "install", "--quiet", "--index-url", url,
        ASR_PINNED_RUNTIME, ASR_PINNED_CTRANSLATE2, ...(pinnedWheels ? MANDARIN_WHEELS : [ASR_PINNED_PYAV]),
      ), signal, env);
      throwIfAborted(signal);
      if (result.code === 0) return;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw createAbortError();
      throwIfAborted(signal);
    }
    logStage?.(`ASR 运行时安装源 ${name} 失败。`);
  }
  throw new Error("pip install for the managed ASR runtime failed on all configured indices");
}

export function modelInstallBudgetBytes(modelSpec: AsrModelSpec): number {
  return Math.ceil(
    modelSpec.approximateMB * 1024 * 1024 * MODEL_BUDGET_MULTIPLIER +
    MODEL_BUDGET_OVERHEAD_BYTES,
  );
}

export function validateModelInstallTree(
  modelPath: string,
  maxBytes: number,
  maxFiles: number = MAX_MODEL_FILES,
): { bytes: number; files: number } {
  const root = path.resolve(modelPath);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("ASR model staging path is unsafe");
  }

  const stack = [root];
  let bytes = 0;
  let files = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        throw new Error("ASR model staging contains a symbolic link");
      }
      if (stat.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error("ASR model staging contains an unsupported entry");
      }
      files += 1;
      bytes += stat.size;
      if (files > maxFiles || bytes > maxBytes) {
        throw new Error("ASR model staging exceeded its storage budget");
      }
    }
  }
  return { bytes, files };
}

export async function downloadModel(
  options: Omit<Parameters<typeof downloadVerifiedModel>[0], "installEnv"> & { installEnv?: NodeJS.ProcessEnv },
): Promise<string> {
  const installEnv = buildAsrInstallEnv(options.installEnv ?? process.env);
  const release = acquireAsrInstallLock(options.asrRoot);
  try {
    return await downloadVerifiedModel({ ...options, installEnv });
  } finally {
    release();
  }
}

export function probeAudio() {
  const sampleRate = 16_000;
  const sampleCount = sampleRate;
  const wav = Buffer.alloc(44 + sampleCount * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(sampleCount * 2, 40);
  return wav;
}

export async function verifyModel(
  venvPython: PythonCommand,
  modelPath: string,
  executionProfile: AsrExecutionProfile = ASR_CPU_EXECUTION_PROFILE,
  spawnFn: typeof execFile = execFile,
  recognition?: AsrState["profile"],
): Promise<void> {
  const profile = resolveExecutionProfile(
    executionProfile.device,
    executionProfile.computeType,
  );
  if (profile === undefined) {
    throw new AsrReadinessError("model_probe_failed");
  }
  const probePath = path.join(os.tmpdir(), `.bilibili-mcp-asr-probe-${randomUUID()}.wav`);
  const wav = probeAudio();
  const script = [
    "import ctypes, importlib.metadata, re, sys",
    "def fail(category, code):",
    "    print('FAILED:' + category, flush=True)",
    "    raise SystemExit(code)",
    "try:",
    "    model_path, probe_path, pinned_ct2, device, compute_type = sys.argv[1:6]",
    "    if importlib.metadata.version('ctranslate2') != pinned_ct2:",
    "        fail('runtime_version_mismatch', 22)",
    "    try:",
    "        av_version = importlib.metadata.version('av') or ''",
    // Match normalized Python release versions and capture the major component.
    "        av_release = re.fullmatch(r'(?:[0-9]+!)?([0-9]+)(?:\\.[0-9]+)*'",
    "                                 r'(?:(?:a|b|rc)[0-9]+)?(?:\\.post[0-9]+)?(?:\\.dev[0-9]+)?'",
    "                                 r'(?:\\+[a-z0-9]+(?:\\.[a-z0-9]+)*)?', av_version)",
    `        if av_release is None or not ${ASR_PYAV_MIN_MAJOR} <= int(av_release[1]) < ${ASR_PYAV_MAX_MAJOR_EXCLUSIVE}:`,
    "            fail('runtime_version_mismatch', 22)",
    "    except (importlib.metadata.PackageNotFoundError, ValueError):",
    "        fail('runtime_version_mismatch', 22)",
    "    if device == 'cuda':",
    "        try:",
    "            cuda = ctypes.WinDLL('nvcuda.dll') if sys.platform == 'win32' else ctypes.CDLL('libcuda.so.1')",
    "        except OSError:",
    "            fail('cuda_runtime_missing', 21)",
    "        status = int(cuda.cuInit(0))",
    "        if status in (35, 803):",
    "            fail('runtime_version_mismatch', 22)",
    "        if status == 100:",
    "            fail('no_nvidia_gpu', 20)",
    "        if status != 0:",
    "            fail('model_probe_failed', 23)",
    "        count = ctypes.c_int()",
    "        status = int(cuda.cuDeviceGetCount(ctypes.byref(count)))",
    "        if status in (35, 803):",
    "            fail('runtime_version_mismatch', 22)",
    "        if status == 100 or (status == 0 and count.value == 0):",
    "            fail('no_nvidia_gpu', 20)",
    "        if status != 0:",
    "            fail('model_probe_failed', 23)",
    "    from faster_whisper import WhisperModel",
    "    model = WhisperModel(model_path, device=device, compute_type=compute_type)",
    ...(recognition === "mandarin" ? [
      "    import numpy as np",
      "    from faster_whisper.vad import get_speech_timestamps",
      "    get_speech_timestamps(np.zeros(16000, dtype=np.float32), min_silence_duration_ms=500)",
    ] : []),
    "    segments, _ = model.transcribe(probe_path, beam_size=1)",
    "    for _ in segments:",
    "        pass",
    "except Exception as error:",
    "    message = str(error).lower()",
    "    if device == 'cuda':",
    "        if any(token in message for token in ('insufficient driver', 'driver mismatch', 'unsupported cuda version')):",
    "            fail('runtime_version_mismatch', 22)",
    "        if any(token in message for token in ('cublas', 'cudnn', 'nvcuda', 'libcuda', 'cuda runtime', 'cannot be loaded', 'library not found', 'dll not found')):",
    "            fail('cuda_runtime_missing', 21)",
    "    fail('model_probe_failed', 23)",
    "print('VERIFIED', flush=True)",
  ].join("\n");

  let result: { code: number | null; stdout: string; stderr: string } | undefined;
  let probeCreated = false;
  let cleanupFailed = false;
  try {
    fs.writeFileSync(probePath, wav, { flag: "wx", mode: 0o600 });
    probeCreated = true;
    result = await spawnFn(
      venvPython.executable,
      toPythonArgs(
        venvPython,
        "-c",
        script,
        modelPath,
        probePath,
        ASR_PINNED_CTRANSLATE2.split("==", 2)[1],
        profile.device,
        profile.computeType,
      ),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    // Map subprocess and local probe failures after cleanup so a cleanup
    // failure can prevent auto fallback from publishing a ready Profile.
  } finally {
    if (probeCreated) {
      try {
        fs.unlinkSync(probePath);
      } catch {
        cleanupFailed = true;
      }
    }
  }
  if (cleanupFailed) {
    throw new AsrReadinessError(
      "model_probe_failed",
      profile.device,
      undefined,
      false,
    );
  }
  if (result === undefined) {
    throw new AsrReadinessError("model_probe_failed", profile.device);
  }

  if (result.code === 0 && result.stdout.trim() === "VERIFIED") {
    return;
  }

  const match = /^FAILED:([a-z_]+)$/.exec(result.stdout.trim());
  const matchedCategory = match !== null &&
      (ASR_FAILURE_CATEGORIES as readonly string[]).includes(match[1])
    ? match[1] as AsrFailureCategory
    : undefined;
  const category = matchedCategory !== undefined &&
      result.code === ASR_READINESS_EXIT_CODES[matchedCategory]
    ? matchedCategory
    : "model_probe_failed";
  throw new AsrReadinessError(category, profile.device);
}

export interface InstallResult {
  success: boolean;
  error?: string;
  pythonPath?: string;
  executionProfile?: AsrExecutionProfile;
  failureCategory?: AsrFailureCategory;
  allowFallback?: boolean;
  failureDevice?: AsrExecutionProfile["device"];
  gpuFailureCategory?: AsrFailureCategory;
  asrPaths: AsrPaths;
}

async function verifyDeviceReadiness(
  venvPython: PythonCommand,
  modelPath: string,
  preference: AsrDevicePreference,
  spawnFn: typeof execFile,
  logStage: (stage: string) => void,
  recognition?: AsrState["profile"],
): Promise<{
  executionProfile: AsrExecutionProfile;
  failureCategory?: AsrFailureCategory;
}> {
  if (preference === "cpu") {
    logStage("正在验证模型最小推理（CPU INT8）...");
    await verifyModel(venvPython, modelPath, ASR_CPU_EXECUTION_PROFILE, spawnFn, recognition);
    return { executionProfile: ASR_CPU_EXECUTION_PROFILE };
  }

  try {
    logStage("正在验证 NVIDIA GPU 最小推理（CUDA Float16）...");
    await verifyModel(venvPython, modelPath, ASR_CUDA_EXECUTION_PROFILE, spawnFn, recognition);
    return { executionProfile: ASR_CUDA_EXECUTION_PROFILE };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    const readinessError = error instanceof AsrReadinessError
      ? error
      : new AsrReadinessError("model_probe_failed", "cuda");
    if (preference === "cuda" || !readinessError.allowFallback) {
      throw readinessError;
    }

    logStage(`GPU 验证未通过（${readinessError.category}），正在验证 CPU INT8 回退...`);
    try {
      await verifyModel(venvPython, modelPath, ASR_CPU_EXECUTION_PROFILE, spawnFn, recognition);
    } catch (cpuError) {
      if (cpuError instanceof Error && cpuError.name === "AbortError") {
        throw cpuError;
      }
      const cpuReadinessError = cpuError instanceof AsrReadinessError
        ? cpuError
        : new AsrReadinessError("model_probe_failed", "cpu");
      throw new AsrReadinessError(
        cpuReadinessError.category,
        "cpu",
        readinessError.category,
      );
    }
    return {
      executionProfile: ASR_CPU_EXECUTION_PROFILE,
      failureCategory: readinessError.category,
    };
  }
}

export async function verifyInstalledDeviceReadiness(
  paths: Pick<AsrPaths, "venv" | "model">,
  preference: AsrDevicePreference = "auto",
  signal?: AbortSignal,
  spawnFn: typeof execFile = execFile,
  recognition?: AsrState["profile"],
): Promise<{
  executionProfile: AsrExecutionProfile;
  failureCategory?: AsrFailureCategory;
}> {
  return await verifyDeviceReadiness(
    pythonCommandForVenv(paths.venv),
    paths.model,
    preference,
    (file, args) => spawnFn(file, args, signal),
    () => undefined,
    recognition,
  );
}

function cleanupModelStaging(asrPaths: AsrPaths, staging: string): void {
  const root = path.resolve(asrPaths.root);
  const target = path.resolve(staging);
  if (
    path.dirname(target) !== root ||
    !path.basename(target).startsWith(".models-staging-")
  ) {
    throw new Error("Refused unsafe ASR model staging cleanup");
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function prepareRuntimeStaging(asrPaths: AsrPaths): string {
  const root = path.resolve(asrPaths.root);
  const venv = path.resolve(asrPaths.venv);
  if (path.dirname(venv) !== root || path.basename(venv) !== "venv") {
    throw new Error("ASR runtime path is outside the managed root");
  }
  return fs.mkdtempSync(path.join(root, ".venv-staging-"));
}

function cleanupRuntimeStaging(asrPaths: AsrPaths, staging: string): void {
  const root = path.resolve(asrPaths.root);
  const target = path.resolve(staging);
  if (
    path.dirname(target) !== root ||
    !path.basename(target).startsWith(".venv-staging-")
  ) {
    throw new Error("Refused unsafe ASR runtime staging cleanup");
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function pruneVenvBackups(asrPaths: AsrPaths): void {
  const root = path.resolve(asrPaths.root);
  const venv = path.resolve(asrPaths.venv);
  if (path.dirname(venv) !== root || path.basename(venv) !== "venv" || nearestSafeDirectory(root) !== root) {
    return;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(".venv-backup-") || entry.length <= ".venv-backup-".length) continue;
    const candidate = path.resolve(root, entry);
    if (path.dirname(candidate) !== root || path.basename(candidate) !== entry) continue;
    try {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {}
  }
}

interface AsrPreflightOptions {
  asrBase?: string;
  profile?: AsrState["profile"];
  modelKey?: AsrModelKey;
  pythonOverride?: string;
  runtimeOnly?: boolean;
  repair?: boolean;
  fsLstatSync?: typeof fs.lstatSync;
  spawnFn?: typeof execFile;
  signal?: AbortSignal;
}

type AsrPreflightResult =
  | {
      ok: true;
      python?: PythonCommand;
      portable: boolean;
      profile?: AsrState["profile"];
      modelSpec: AsrModelSpec;
      hasReadyInstallation: boolean;
      modelBudgetBytes: number;
      modelDownloadBytes: number;
      requiredBytes: number;
      availableBytes: number;
    }
  | { ok: false; reason: string; suggestion: string };

export async function runAsrPreflight(options: AsrPreflightOptions = {}): Promise<AsrPreflightResult> {
  if (options.signal?.aborted) {
    return { ok: false, reason: "ASR 预检已取消。", suggestion: "需要继续时可重新运行 setup --asr。" };
  }
  const paths = deriveAsrPaths(options.asrBase);
  const lstatSync = options.fsLstatSync ?? fs.lstatSync;
  const pathSuggestion = "请确认 ASR 目录及其上级路径可访问、可写，且目标目录没有被文件或符号链接占用。";
  let existingPath: string;
  try {
    const existing = nearestSafeDirectory(paths.root, lstatSync);
    if (existing === null) {
      return { ok: false, reason: "ASR 路径被文件或符号链接占用。", suggestion: pathSuggestion };
    }
    if (options.runtimeOnly && (lstatSync(paths.venv, { throwIfNoEntry: false }) ||
        lstatSync(paths.stateFile, { throwIfNoEntry: false }))) {
      return { ok: false, reason: "存在未完成的托管安装。", suggestion: "请先用 m 管理并修复托管运行环境。" };
    }
    existingPath = existing;
    fs.accessSync(existingPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return { ok: false, reason: "无法检查或访问 ASR 安装目录。", suggestion: pathSuggestion };
  }

  let modelSpec: AsrModelSpec;
  try {
    modelSpec = resolveModelSpec(options.modelKey ?? "small");
  } catch {
    return { ok: false, reason: "ASR 模型选择无效。", suggestion: "请选择 tiny、base 或 small。" };
  }
  if (options.profile !== undefined && (options.profile !== "mandarin" || modelSpec.key !== "small" || !supportsMandarin)) {
    return { ok: false, reason: "中文分段方案需要 Windows x64 和 small 模型。", suggestion: "可选择自动语言识别的 small。" };
  }
  const existingState = readAsrState(paths.stateFile);
  const hasReadyInstallation = existingState.kind === "ready";
  const reusable = existingState.modelKey === modelSpec.key && (options.repair || options.profile
    ? await verifyWeights(paths.model, modelSpec.key, options.signal).catch(() => false)
    : hasReadyInstallation);
  const modelBudgetBytes = reusable || options.runtimeOnly ? 0 : modelInstallBudgetBytes(modelSpec);
  let modelDownloadBytes = 0;
  let requiredBytes = VENV_RUNTIME_BUDGET_BYTES + modelBudgetBytes;
  if (modelBudgetBytes > 0) {
    try {
      const { modelBytes, cachedBytes } = modelDownloadBudget(paths.root, modelSpec);
      modelDownloadBytes = modelBytes - cachedBytes;
      requiredBytes += modelDownloadBytes;
    } catch {
      return { ok: false, reason: "ASR 下载缓存包含不安全或不可访问的路径。", suggestion: pathSuggestion };
    }
  }
  const pythonOverride = options.pythonOverride ?? process.env.BILIBILI_ASR_PYTHON;
  const managedPython = pythonCommandForVenv(paths.venv).executable;
  if (pythonOverride?.trim() && path.relative(managedPython, pythonOverride.trim()) === "") {
    return { ok: false, reason: "不能从即将替换的解释器建立新环境。", suggestion: "请取消 BILIBILI_ASR_PYTHON 覆盖或指定其他 Python。" };
  }
  const existingPortable = hasReadyInstallation && supportsMandarin &&
    fs.existsSync(path.join(path.dirname(managedPython), "python313.dll"));
  let portable = !pythonOverride?.trim() && (options.profile === "mandarin" || existingPortable);
  const candidates = hasReadyInstallation && !pythonOverride?.trim()
    ? [pythonCommandForVenv(paths.venv), ...defaultCandidates()]
    : undefined;
  const probe = new AbortController();
  const unlinkAbort = linkAbortSignal(options.signal, probe);
  const probeTimeout = setTimeout(() => probe.abort(), PYTHON_PREFLIGHT_TIMEOUT_MS);
  const spawnFn = options.spawnFn ?? execFile;
  let python: PythonCommand | undefined;
  try {
    if (!portable) python = await discoverPython(async (file, args) => {
      throwIfAborted(probe.signal);
      const result = await spawnFn(file, args, probe.signal);
      throwIfAborted(probe.signal);
      return result;
    }, pythonOverride, candidates);
  } catch {
    if (options.signal?.aborted) {
      return { ok: false, reason: "ASR 预检已取消。", suggestion: "需要继续时可重新运行 setup --asr。" };
    }
    if (!supportsMandarin || !options.runtimeOnly || pythonOverride?.trim()) {
      return {
        ok: false,
        reason: probe.signal.aborted ? "未能在 5 秒内确认 Python 3.9+ 可用。" : "未找到可运行的 Python 3.9+。",
        suggestion: "请安装 Python 3.9+，或将 BILIBILI_ASR_PYTHON 指向可用的 Python 可执行文件。",
      };
    }
    portable = true;
  } finally {
    clearTimeout(probeTimeout);
    unlinkAbort();
  }

  if (portable) {
    requiredBytes += 128 * 1024 * 1024;
    if (!path.isAbsolute(systemTar) || !fs.existsSync(systemTar) || !regularFile(systemTar)) {
      return { ok: false, reason: "Windows 系统解压工具不可用。", suggestion: "请检查系统 tar.exe，或指定本地 Python 3.13。" };
    }
  }
  let availableBytes: number;
  try {
    const stats = fs.statfsSync(existingPath);
    availableBytes = stats.bavail * stats.bsize;
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      throw new Error("Invalid free disk space");
    }
  } catch {
    return { ok: false, reason: "无法查询 ASR 安装目录的磁盘空间。", suggestion: "请检查目标磁盘是否可访问后重试。" };
  }
  if (availableBytes < requiredBytes) {
    const mib = 1024 * 1024;
    return {
      ok: false,
      reason: `ASR 磁盘空间不足，运行环境和模型共需约 ${Math.ceil(requiredBytes / mib)} MiB，当前可用 ${Math.floor(availableBytes / mib)} MiB。`,
      suggestion: "请在目标磁盘释放空间，或选择更小的模型后重试。",
    };
  }
  return { ok: true, python, portable, profile: options.profile, modelSpec, hasReadyInstallation, modelBudgetBytes, modelDownloadBytes, requiredBytes, availableBytes };
}

async function deployPortablePython(
  root: string, target: string, spawnFn: typeof execFile, options: Parameters<typeof downloadPortablePython>[1],
) {
  const archive = await downloadPortablePython(root, options);
  const command = pythonCommandForVenv(target);
  const bin = path.dirname(command.executable);
  fs.mkdirSync(bin, { mode: 0o700 });
  const unpacked = await spawnFn(systemTar, ["-xf", archive, "--strip-components", "1", "-C", bin]);
  if (unpacked.code !== 0 || nearestSafeDirectory(bin) !== bin || !regularFile(command.executable)) {
    throw new Error("独立 Python 解压失败。");
  }
  const version = await spawnFn(command.executable, ["-I", "--version"]);
  if (version.code !== 0 || version.stdout.trim() !== "Python 3.13.18") throw new Error("独立 Python 未通过验证。");
  return command;
}

export async function installImportRuntime(
  paths: AsrPaths, spawn: typeof execFile = execFile, signal?: AbortSignal, fetchFn?: typeof fetch,
) {
  const spawnFn: typeof execFile = (file, args, operation, env) => spawn(file, args, operation ?? signal, env);
  const check = await runAsrPreflight({ asrBase: paths.root, runtimeOnly: true, spawnFn, signal });
  if (!check.ok) throw new Error(check.reason);
  const release = acquireAsrInstallLock(paths.root);
  let staging: string | undefined;
  try {
    if (fs.lstatSync(paths.venv, { throwIfNoEntry: false }) ||
        fs.lstatSync(paths.stateFile, { throwIfNoEntry: false })) {
      throw new Error("已有托管安装，请先诊断或修复。");
    }
    staging = prepareRuntimeStaging(paths);
    const env = buildAsrInstallEnv(process.env);
    const python = check.python ? await createVenv(check.python, staging, spawnFn)
      : await deployPortablePython(paths.root, staging, spawnFn, { installEnv: env, fetchFn, signal });
    await installRuntimeFromSources(python, spawnFn, { env, signal, pinnedWheels: check.portable });
    throwIfAborted(signal);
    fs.renameSync(staging, paths.venv);
    staging = undefined;
    pruneVenvBackups(paths);
  } finally {
    try {
      if (staging) cleanupRuntimeStaging(paths, staging);
    } finally {
      release();
    }
  }
}

interface AsrInstallationOptions extends AsrPreflightOptions {
  fsMkdirSync?: typeof fs.mkdirSync;
  fsUnlinkSync?: typeof fs.unlinkSync;
  installEnv?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  devicePreference?: AsrDevicePreference;
  onStage?: (stage: string) => void;
  heartbeatIntervalMs?: number;
}

async function withHeartbeat<T>(
  stage: string | (() => string),
  operation: () => Promise<T>,
  { onStage, heartbeatIntervalMs = 5_000, signal }: AsrInstallationOptions,
): Promise<T> {
  throwIfAborted(signal);
  const status = typeof stage === "string" ? () => stage : stage;
  onStage?.(status());
  const started = performance.now();
  let observerError: { cause: unknown } | undefined;
  const timer = onStage && setInterval(() => {
    const elapsedSeconds = Math.floor((performance.now() - started) / 1_000);
    try {
      onStage(`${status()}（已耗时 ${elapsedSeconds} 秒）`);
    } catch (cause) {
      observerError = { cause };
      clearInterval(timer);
    }
  }, heartbeatIntervalMs);
  const stop = () => clearInterval(timer);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    throwIfAborted(signal);
    const result = await operation();
    throwIfAborted(signal);
    if (observerError !== undefined) throw observerError.cause;
    return result;
  } finally {
    stop();
    signal?.removeEventListener("abort", stop);
  }
}

export async function runAsrInstallation(options: AsrInstallationOptions = {}): Promise<InstallResult> {
  const asrPaths = deriveAsrPaths(options.asrBase);
  const devicePreference = resolveDevicePreference(options.devicePreference ?? (options.profile ? "cpu" : "auto"));
  if (devicePreference === undefined) {
    return {
      success: false,
      error: "Invalid ASR device preference. Expected auto, cpu, or cuda.",
      asrPaths,
    };
  }
  const preflight = await runAsrPreflight(options);
  if (!preflight.ok) {
    return { success: false, error: `${preflight.reason} ${preflight.suggestion}`, asrPaths };
  }
  const { python, modelSpec, hasReadyInstallation, modelBudgetBytes } = preflight;
  const mkdirSyncFn = options.fsMkdirSync ?? fs.mkdirSync;
  const unlinkSyncFn = options.fsUnlinkSync ?? fs.unlinkSync;
  const spawnProcess = options.spawnFn ?? execFile;
  const spawnFn: typeof execFile = options.signal === undefined
    ? spawnProcess
    : (file, args, signal, env) => spawnProcess(file, args, signal ?? options.signal, env);
  const logStage = options.onStage ?? (() => {});
  let venvStaging: string | undefined;
  let venvBackup: string | undefined;
  let runtimePublished = false;
  let modelStaging: string | undefined;
  let modelBackup: string | undefined;
  let modelCache: string | undefined;
  let modelPublished = false;
  let stateBackup: string | undefined;
  let releaseInstallLock: (() => void) | undefined;

  try {
    throwIfAborted(options.signal);
    const installEnv = buildAsrInstallEnv(options.installEnv ?? process.env);
    releaseInstallLock = acquireAsrInstallLock(asrPaths.root);
    const current = readAsrState(asrPaths.stateFile);
    const ready = current.kind === "ready";
    const reusable = current.modelKey === modelSpec.key && (options.repair || options.profile
      ? await verifyWeights(asrPaths.model, modelSpec.key, options.signal)
      : ready);
    if (ready !== hasReadyInstallation || reusable !== (modelBudgetBytes === 0)) {
      throw new Error("ASR 安装状态在预检期间发生变化，请重新运行 setup --asr。");
    }
    const existingVenv = fs.lstatSync(asrPaths.venv, { throwIfNoEntry: false });
    if (existingVenv) {
      if (!existingVenv.isDirectory() || existingVenv.isSymbolicLink()) throw new Error("Unsafe ASR runtime");
      logStage("正在替换旧运行环境，新环境发布成功后将自动清理旧 .venv-backup-* 目录。");
    }
    const target = prepareRuntimeStaging(asrPaths);
    venvStaging = target;
    const venvPython = python
      ? await withHeartbeat("正在创建虚拟环境...", () => createVenv(python, target, spawnFn, mkdirSyncFn), options)
      : await withHeartbeat("正在校验并部署独立 Python 3.13.18...", () => deployPortablePython(
          asrPaths.root, target, spawnFn, { installEnv, fetchFn: options.fetchFn, signal: options.signal },
        ), options);

    await withHeartbeat("正在安装受控 ASR 运行时...", () => installRuntimeFromSources(
      venvPython, spawnFn, {
        env: installEnv, signal: options.signal, onStage: logStage, pinnedWheels: preflight.portable || !!options.profile,
      },
    ), options);

    let candidateModel = asrPaths.model;
    if (modelBudgetBytes > 0) {
      const downloadStage = `正在下载模型（约 ${modelSpec.approximateMB} MB）`;
      let downloadStatus = downloadStage;
      const cache = await withHeartbeat(() => downloadStatus, () =>
        downloadVerifiedModel({
          asrRoot: asrPaths.root, modelSpec, installEnv, fetchFn: options.fetchFn, signal: options.signal,
          onProgress: ({ source, downloadedBytes, totalBytes }) => {
            downloadStatus = `${downloadStage} ${source} ${downloadedBytes} / ${totalBytes} 字节`;
          },
        }), options);
      modelCache = cache;
      const staging = path.join(asrPaths.root, `.models-staging-${randomUUID()}`);
      fs.mkdirSync(staging, { mode: 0o700 });
      modelStaging = staging;
      for (const { name } of modelFileManifest(modelSpec.key)) {
        throwIfAborted(options.signal);
        await fs.promises.copyFile(
          path.join(cache, name), path.join(staging, name),
          fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE,
        );
      }
      candidateModel = staging;
    }

    const readiness = await withHeartbeat("正在验证 ASR 设备...", () =>
      verifyDeviceReadiness(venvPython, candidateModel, devicePreference, spawnFn, logStage, options.profile), options);
    if (modelStaging !== undefined) {
      validateModelInstallTree(modelStaging, modelBudgetBytes);
    }

    if (hasReadyInstallation) {
      const candidateStateBackup = path.join(
        asrPaths.root,
        `.state-backup-${randomUUID()}.json`,
      );
      fs.renameSync(asrPaths.stateFile, candidateStateBackup);
      stateBackup = candidateStateBackup;
    }

    if (existingVenv) {
      const venvStat = fs.lstatSync(asrPaths.venv);
      if (!venvStat.isDirectory() || venvStat.isSymbolicLink()) {
        throw new Error("Existing ASR runtime path is unsafe");
      }
      const candidateVenvBackup = path.join(asrPaths.root, `.venv-backup-${randomUUID()}`);
      fs.renameSync(asrPaths.venv, candidateVenvBackup);
      venvBackup = candidateVenvBackup;
    }
    if (fs.lstatSync(asrPaths.venv, { throwIfNoEntry: false })) throw new Error("ASR runtime changed during setup.");
    fs.renameSync(venvStaging, asrPaths.venv);
    runtimePublished = true;
    venvStaging = undefined;

    if (modelStaging !== undefined) {
      if (fs.existsSync(asrPaths.model)) {
        const modelStat = fs.lstatSync(asrPaths.model);
        if (!modelStat.isDirectory() || modelStat.isSymbolicLink()) {
          throw new Error("Existing ASR model path is unsafe");
        }
        const candidateModelBackup = path.join(
          asrPaths.root,
          `.models-backup-${randomUUID()}`,
        );
        fs.renameSync(asrPaths.model, candidateModelBackup);
        modelBackup = candidateModelBackup;
      }
      fs.renameSync(modelStaging, asrPaths.model);
      modelStaging = undefined;
      modelPublished = true;
    }

    activateManaged(asrPaths, () => writeAsrState(
      asrPaths.stateFile,
      modelSpec.key,
      { ...readiness, profile: options.profile },
      fs.writeFileSync,
      fs.renameSync,
      unlinkSyncFn,
      mkdirSyncFn,
    ));

    // Publication is complete. Backup deletion is best-effort and cannot turn
    // an already-active verified Profile into a reported failure.
    if (modelBackup !== undefined) {
      try {
        const old = modelBackup;
        const owned = current.modelKey && await verifyWeights(old, current.modelKey) &&
          fs.readdirSync(old).length === modelFileManifest(current.modelKey).length &&
          modelFileManifest(current.modelKey).every(({ name }) => regularFile(path.join(old, name))?.nlink === 1);
        if (owned) fs.rmSync(old, { recursive: true, force: true });
        else logStage("无法确认旧模型完整归属，已在安装目录保留 .models-backup-*。");
      } catch {}
      modelBackup = undefined;
    }
    venvBackup = undefined;
    pruneVenvBackups(asrPaths);
    if (stateBackup !== undefined) {
      try { unlinkSyncFn(stateBackup); } catch { /* best-effort */ }
      stateBackup = undefined;
    }
    if (modelCache !== undefined) await fs.promises.rm(modelCache, { recursive: true, force: true }).catch(() => undefined);
    return {
      success: true,
      pythonPath: hasReadyInstallation || !python
        ? pythonCommandForVenv(asrPaths.venv).executable
        : python.executable,
      executionProfile: readiness.executionProfile,
      failureCategory: readiness.failureCategory,
      asrPaths,
    };
  } catch (error) {
    let rollbackFailed = false;
    if (modelPublished || modelBackup !== undefined) {
      try {
        if (modelPublished) {
          fs.rmSync(asrPaths.model, { recursive: true, force: true });
        }
        if (modelBackup !== undefined && fs.existsSync(modelBackup)) {
          fs.renameSync(modelBackup, asrPaths.model);
        }
        modelBackup = undefined;
      } catch {
        rollbackFailed = true;
      }
    }
    if (runtimePublished || venvBackup !== undefined) {
      try {
        if (runtimePublished && fs.existsSync(asrPaths.venv)) {
          fs.rmSync(asrPaths.venv, { recursive: true, force: true });
        }
        if (venvBackup && fs.existsSync(venvBackup)) {
          fs.renameSync(venvBackup, asrPaths.venv);
        }
        venvBackup = undefined;
      } catch {
        rollbackFailed = true;
      }
    }
    if (stateBackup !== undefined) {
      if (!rollbackFailed) {
        try {
          if (fs.existsSync(asrPaths.stateFile)) {
            unlinkSyncFn(asrPaths.stateFile);
          }
          fs.renameSync(stateBackup, asrPaths.stateFile);
          stateBackup = undefined;
        } catch {
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) {
        // The previous state must not describe partially restored artifacts.
        // Leaving its backup inactive makes all future reads fail closed.
        try {
          if (fs.existsSync(asrPaths.stateFile)) {
            unlinkSyncFn(asrPaths.stateFile);
          }
        } catch {
          // The bounded rollback error below remains authoritative.
        }
      }
    }
    if (modelStaging !== undefined) {
      try {
        cleanupModelStaging(asrPaths, modelStaging);
      } catch {
        // Keep the original bounded setup error.
      }
    }
    if (venvStaging !== undefined) {
      try {
        cleanupRuntimeStaging(asrPaths, venvStaging);
      } catch {
        // Keep the original bounded setup error.
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    const readinessError = error instanceof AsrReadinessError ? error : undefined;
    return {
      success: false,
      error: rollbackFailed
        ? "ASR setup failed and the previous installation could not be restored"
        : message,
      failureCategory: readinessError?.category,
      ...((rollbackFailed || readinessError?.allowFallback === false) && { allowFallback: false }),
      failureDevice: readinessError?.device,
      gpuFailureCategory: readinessError?.gpuFailureCategory,
      asrPaths,
    };
  } finally {
    releaseInstallLock?.();
  }
}
