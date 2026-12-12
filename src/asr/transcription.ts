import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import {
  getPlaybackAudioSet,
  MAX_ASR_DURATION_SECONDS,
  validatePlaybackMediaUrl,
  type PlaybackAudioCandidate,
  type PlaybackAudioSet,
} from "../bilibili/playback.js";
import type { SubtitleBodyItem } from "../bilibili/types.js";
import {
  createAbortError,
  getOperationSignal,
  linkAbortSignal,
  throwIfAborted,
} from "../security/operation-context.js";
import {
  FakeIpDnsError,
  pinnedHttpsFetch,
} from "../security/pinned-https.js";
import { sanitizeRemoteText } from "../utils/bounded-text.js";
import { AsrError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import {
  AsrReadinessError,
  acquireAsrInstallLock,
  buildAsrChildEnv,
  verifyInstalledDeviceReadiness,
} from "./installer.js";
import {
  resolveExecutionProfile,
  venvPythonExe,
  writeAsrState,
  type AsrPaths,
  type AsrExecutionProfile,
  type AsrFailureCategory,
  type AsrState,
} from "./state.js";
import { readPreset, verifyNano, verifyWeights, type NanoEnvironment } from "./selection.js";
import { AUTOMATIC_RECOGNITION_MS, RecognitionBudget } from "./policy.js";
import { serviceKey } from "./service-config.js";
import { transcribeService } from "./service.js";
import { CLASSIC_WHISPER_SCRIPT, recognitionWindow, WHISPER_SAMPLE_RATE, WINDOWED_WHISPER_SCRIPT, type RecognitionRange } from "./whisper.js";
import { NANO_SCRIPT } from "./nano.js";
import { providerIdentity, readAsrProvider, type AsrProvenance, type AsrProvider } from "./provider.js";
import { ASR_PROGRESS_INTERVAL_MS, type AsrProgressObserver } from "./progress.js";

import {
  MAX_ASR_AUDIO_BYTES, MAX_ASR_REDIRECTS, ASR_DOWNLOAD_TIMEOUT_MS,
  ASR_TRANSCRIPTION_TIMEOUT_MS, MAX_ASR_STDOUT_BYTES, MAX_ASR_SEGMENTS, MAX_ASR_TRANSCRIPT_CHARS,
} from "./limits.js";
export * from "./limits.js";
export const ASR_TEMP_PREFIX = "bilibili-mcp-asr-";
const createdAsrTempDirs = new Set<string>();

function isAsrRequestTempDir(tempDir: string): boolean {
  const name = path.basename(tempDir);
  const suffix = name.slice(ASR_TEMP_PREFIX.length);
  return name.startsWith(ASR_TEMP_PREFIX) && /^[A-Za-z0-9_-]{6}$/.test(suffix);
}

const ALLOWED_AUDIO_CONTENT_TYPES = new Set([
  "audio/mp4",
  "audio/m4a",
  "video/mp4",
  "application/octet-stream",
]);

const PYTHON_LIMITS = [
  "import json, os, sys",
  "sample_budget = int(os.environ.get('ASR_INPUT_SAMPLE_BUDGET', -1))",
  "def check_samples(count):",
  `    if count > ${MAX_ASR_DURATION_SECONDS * WHISPER_SAMPLE_RATE}:`,
  "        sys.exit(43)",
  "    if 0 <= sample_budget < count:",
  "        sys.exit(46)",
  "MEMORY_LIMIT = 4 * 1024 * 1024 * 1024",
  "CPU_LIMIT_SECONDS = 30 * 60",
  "if sys.platform == 'win32':",
  "    import ctypes",
  "    from ctypes import wintypes",
  "    class LARGE_INTEGER(ctypes.Structure):",
  "        _fields_ = [('QuadPart', ctypes.c_longlong)]",
  "    class BASIC_LIMITS(ctypes.Structure):",
  "        _fields_ = [('PerProcessUserTimeLimit', LARGE_INTEGER), ('PerJobUserTimeLimit', LARGE_INTEGER), ('LimitFlags', wintypes.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t), ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', wintypes.DWORD), ('Affinity', ctypes.c_size_t), ('PriorityClass', wintypes.DWORD), ('SchedulingClass', wintypes.DWORD)]",
  "    class IO_COUNTERS(ctypes.Structure):",
  "        _fields_ = [('ReadOperationCount', ctypes.c_ulonglong), ('WriteOperationCount', ctypes.c_ulonglong), ('OtherOperationCount', ctypes.c_ulonglong), ('ReadTransferCount', ctypes.c_ulonglong), ('WriteTransferCount', ctypes.c_ulonglong), ('OtherTransferCount', ctypes.c_ulonglong)]",
  "    class EXTENDED_LIMITS(ctypes.Structure):",
  "        _fields_ = [('BasicLimitInformation', BASIC_LIMITS), ('IoInfo', IO_COUNTERS), ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t), ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]",
  "    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)",
  "    kernel32.CreateJobObjectW.restype = wintypes.HANDLE",
  "    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]",
  "    kernel32.GetCurrentProcess.restype = wintypes.HANDLE",
  "    kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]",
  "    kernel32.SetInformationJobObject.restype = wintypes.BOOL",
  "    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]",
  "    kernel32.AssignProcessToJobObject.restype = wintypes.BOOL",
  "    job = kernel32.CreateJobObjectW(None, None)",
  "    if not job:",
  "        raise RuntimeError('job containment unavailable')",
  "    limits = EXTENDED_LIMITS()",
  "    limits.BasicLimitInformation.PerProcessUserTimeLimit.QuadPart = CPU_LIMIT_SECONDS * 10_000_000",
  "    limits.BasicLimitInformation.ActiveProcessLimit = 1",
  "    limits.BasicLimitInformation.LimitFlags = 0x00000002 | 0x00000008 | 0x00000100 | 0x00000200 | 0x00002000",
  "    limits.ProcessMemoryLimit = MEMORY_LIMIT",
  "    limits.JobMemoryLimit = MEMORY_LIMIT",
  "    if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):",
  "        raise RuntimeError('job limits unavailable')",
  "    if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):",
  "        raise RuntimeError('job assignment unavailable')",
  "else:",
  "    import resource",
  "    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))",
  "    resource.setrlimit(resource.RLIMIT_CPU, (CPU_LIMIT_SECONDS, CPU_LIMIT_SECONDS))",
  "    if hasattr(resource, 'RLIMIT_NPROC'):",
  "        soft, hard = resource.getrlimit(resource.RLIMIT_NPROC)",
  "        cap = 64 if hard < 0 else min(64, hard)",
  "        resource.setrlimit(resource.RLIMIT_NPROC, (cap, cap))",
].join("\n");

export interface AsrTranscriptionResult {
  processedSeconds?: number;
  text?: string;
  language?: string;
  segments: SubtitleBodyItem[];
}

export interface AsrTranscriptionRequest {
  bvid: string;
  cid: number;
  durationSeconds: number;
  range?: RecognitionRange;
}

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface AsrTranscriptionDependencies {
  provider?: AsrProvider;
  automatic?: "smart" | "local-first";
  onMigrated?: (identity: string) => void;
  getPlayback?: (
    bvid: string,
    cid: number,
    signal?: AbortSignal,
  ) => Promise<PlaybackAudioSet>;
  getPaths?: () => AsrPaths;
  getState?: (stateFile: string) => AsrState;
  createTempDir?: (prefix: string) => Promise<string>;
  removeTempDir?: (tempDir: string) => Promise<void>;
  downloadAudio?: (
    candidates: PlaybackAudioCandidate[],
    destination: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  runRuntime?: (
    pythonExecutable: string,
    modelPath: string,
    audioPath: string,
    executionProfile: AsrExecutionProfile,
    signal?: AbortSignal,
    range?: RecognitionRange,
  ) => Promise<AsrTranscriptionResult>;
  migrateLegacyState?: (
    paths: AsrPaths,
    state: AsrState,
    signal?: AbortSignal,
  ) => Promise<AsrExecutionProfile>;
}

let activeTranscriptions = 0;
const budget = new RecognitionBudget();

export function buildAsrRuntimeEnv(
  source: Record<string, string | undefined>,
): Record<string, string> {
  const sanitized = buildAsrChildEnv(source);
  const allowed = new Set([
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
    "NO_COLOR",
    "CUDA_PATH",
    "LD_LIBRARY_PATH",
    "HF_HUB_OFFLINE",
    "TRANSFORMERS_OFFLINE",
  ]);
  const env: Record<string, string> = {
    OMP_NUM_THREADS: "4",
    MKL_NUM_THREADS: "4",
    OPENBLAS_NUM_THREADS: "4",
    NUMEXPR_NUM_THREADS: "4",
    TOKENIZERS_PARALLELISM: "false",
  };
  for (const [key, value] of Object.entries(sanitized)) {
    if (value !== undefined && allowed.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

function assertDuration(durationSeconds: number | undefined): void {
  if (durationSeconds === undefined) {
    throw new AsrError(
      "ASR_AUDIO_UNAVAILABLE",
      "The selected Part has no trustworthy duration metadata.",
    );
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new AsrError(
      "ASR_AUDIO_UNAVAILABLE",
      "The selected Part has invalid duration metadata.",
    );
  }
  if (durationSeconds > MAX_ASR_DURATION_SECONDS) {
    throw new AsrError(
      "ASR_LIMIT_EXCEEDED",
      `The selected Part exceeds the ${MAX_ASR_DURATION_SECONDS}-second ASR limit.`,
    );
  }
}

async function readBoundedBody(
  response: Response,
  destination: string,
  aggregateBudget: { remainingBytes: number },
  onProgress?: AsrProgressObserver,
): Promise<void> {
  const contentLength = response.headers.get("content-length");
  const expected = contentLength === null ? undefined : Number(contentLength);
  if (expected !== undefined) {
    if (!Number.isFinite(expected) || expected < 0) {
      throw new AsrError(
        "ASR_AUDIO_UNAVAILABLE",
        "The temporary audio response has an invalid length.",
        true,
      );
    }
    if (expected > aggregateBudget.remainingBytes) {
      throw new AsrError(
        "ASR_LIMIT_EXCEEDED",
        "The temporary audio exceeds the 128 MiB ASR limit.",
      );
    }
  }

  const rawContentType = response.headers.get("content-type") ?? "";
  const contentType = rawContentType.split(";", 1)[0].trim().toLowerCase();
  if (!ALLOWED_AUDIO_CONTENT_TYPES.has(contentType)) {
    throw new AsrError(
      "ASR_AUDIO_UNAVAILABLE",
      "The temporary media response is not a supported audio type.",
      true,
    );
  }
  if (!response.body) {
    throw new AsrError(
      "ASR_AUDIO_UNAVAILABLE",
      "The temporary audio response has no body.",
      true,
    );
  }

  const handle = await fs.promises.open(destination, "wx", 0o600);
  const reader = response.body.getReader();
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      aggregateBudget.remainingBytes -= value.byteLength;
      if (aggregateBudget.remainingBytes < 0) {
        await reader.cancel();
        throw new AsrError(
          "ASR_LIMIT_EXCEEDED",
          "The temporary audio exceeds the 128 MiB ASR limit.",
        );
      }
      await handle.writeFile(value);
      onProgress?.({ stage: "download", receivedBytes: received, totalBytes: expected });
    }
  } finally {
    await handle.close();
  }

  if (received === 0) {
    throw new AsrError(
      "ASR_AUDIO_UNAVAILABLE",
      "The temporary audio response is empty.",
      true,
    );
  }
}

async function fetchAudioResponse(
  initialUrl: string,
  signal: AbortSignal,
  fetchFn: FetchFn,
): Promise<Response> {
  let currentUrl = validatePlaybackMediaUrl(initialUrl);
  for (let redirects = 0; redirects <= MAX_ASR_REDIRECTS; redirects += 1) {
    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
        method: "GET",
        headers: {
          "User-Agent": config.userAgent,
          Referer: config.referer,
          Accept: "audio/mp4,audio/*;q=0.9,application/octet-stream;q=0.5",
        },
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (redirects > 0 && error instanceof FakeIpDnsError) {
        throw new Error("Media redirect resolution failed");
      }
      throw error;
    }

    if (response.status >= 300 && response.status < 400) {
      if (redirects === MAX_ASR_REDIRECTS) {
        throw new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          "The temporary audio exceeded the redirect limit.",
          true,
        );
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          "The temporary audio redirect was invalid.",
          true,
        );
      }
      await response.body?.cancel();
      currentUrl = validatePlaybackMediaUrl(new URL(location, currentUrl).toString());
      continue;
    }

    if (!response.ok) {
      throw new AsrError(
        "ASR_AUDIO_UNAVAILABLE",
        `The temporary audio request failed with HTTP ${response.status}.`,
        response.status >= 500 || response.status === 408 || response.status === 429,
      );
    }
    return response;
  }

  throw new AsrError(
    "ASR_AUDIO_UNAVAILABLE",
    "The temporary audio could not be retrieved.",
    true,
  );
}

export async function downloadPlaybackAudio(
  candidates: PlaybackAudioCandidate[],
  destination: string,
  fetchFn: FetchFn = pinnedHttpsFetch,
  timeoutMs: number = ASR_DOWNLOAD_TIMEOUT_MS,
  callerSignal?: AbortSignal,
  maxBytes: number = MAX_ASR_AUDIO_BYTES,
  onProgress?: AsrProgressObserver,
): Promise<void> {
  const signal = getOperationSignal(callerSignal);
  throwIfAborted(signal);
  const target = path.resolve(destination);
  const requestDir = path.dirname(target);
  if (
    path.dirname(requestDir) !== path.resolve(os.tmpdir()) ||
    !isAsrRequestTempDir(requestDir) ||
    !createdAsrTempDirs.has(requestDir) ||
    path.basename(target) !== "audio.m4a"
  ) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Refused an unsafe ASR temporary audio path.",
    );
  }

  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > MAX_ASR_AUDIO_BYTES
  ) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Refused an invalid ASR audio byte budget.",
    );
  }

  let lastError: unknown;
  let attemptedCandidates = 0;
  let fakeIpDnsFailures = 0;
  const aggregateBudget = { remainingBytes: maxBytes };
  const controller = new AbortController();
  const unlinkAbort = linkAbortSignal(signal, controller);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    for (const candidate of candidates.slice(0, 3)) {
      throwIfAborted(signal);
      attemptedCandidates += 1;
      try {
        await fs.promises.rm(destination, { force: true });
        const response = await fetchAudioResponse(candidate.url, controller.signal, fetchFn);
        await readBoundedBody(response, destination, aggregateBudget, onProgress);
        return;
      } catch (error) {
        await fs.promises.rm(destination, { force: true });
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (error instanceof AsrError && error.code === "ASR_LIMIT_EXCEEDED") {
          throw error;
        }
        if (error instanceof FakeIpDnsError) {
          fakeIpDnsFailures += 1;
        }
        if (
          timedOut &&
          error instanceof Error &&
          error.name === "AbortError"
        ) {
          lastError = new AsrError(
            "ASR_AUDIO_UNAVAILABLE",
            "The temporary audio download timed out.",
            true,
          );
        } else {
          lastError = error;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    unlinkAbort();
    controller.abort();
  }

  if (attemptedCandidates > 0 && fakeIpDnsFailures === attemptedCandidates) {
    throw new AsrError(
      "ASR_FAKE_IP_DNS",
      "All temporary audio candidates resolved only to the standard Fake-IP range.",
    );
  }
  if (lastError instanceof AsrError) throw lastError;
  throw new AsrError(
    "ASR_AUDIO_UNAVAILABLE",
    "The temporary audio could not be retrieved.",
    true,
  );
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: string[],
): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === [...expected].sort()[index]);
}

type RecognitionWindow = ReturnType<typeof recognitionWindow>;

export function parseAsrNdjson(output: string, window?: RecognitionWindow): AsrTranscriptionResult {
  if (Buffer.byteLength(output, "utf8") > MAX_ASR_STDOUT_BYTES) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output exceeded its limit.");
  }
  const lines = output.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (let index = 0; index < lines.length; index += 1) {
    lines[index] = lines[index].replace(/\r$/, "");
  }
  if (lines.some((line) => line.length === 0)) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output contained an empty record.");
  }
  if (lines.length < 2 || lines.length > MAX_ASR_SEGMENTS + 2) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output had an invalid record count.");
  }

  let records: Array<Record<string, unknown>>;
  try {
    records = lines.map((line) => {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("record");
      }
      return parsed as Record<string, unknown>;
    });
  } catch {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output was not valid NDJSON.");
  }

  const meta = records[0];
  if (
    !hasExactKeys(meta, ["type", "language"]) ||
    meta.type !== "meta" ||
    !(
      meta.language === null ||
      (typeof meta.language === "string" &&
        meta.language.length > 0 &&
        meta.language.length <= 64)
    )
  ) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR metadata was invalid.");
  }

  const done = records.at(-1)!;
  if (
    !hasExactKeys(done, window ? ["type", "count", "samples"] : ["type", "count"]) ||
    done.type !== "done" ||
    typeof done.count !== "number" ||
    !Number.isInteger(done.count) ||
    done.count < 0
  ) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR completion record was invalid.");
  }

  let processedSeconds: number | undefined;
  let decodedEnd = Infinity;
  if (window) {
    const { samples } = done;
    if (typeof samples !== "number" || !Number.isInteger(samples) || samples < 0 || samples > window.limit - window.first) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR sample count was invalid.");
    }
    if (!samples || window.first + samples < window.required) {
      throw new AsrError("ASR_AUDIO_UNAVAILABLE", "Decoded audio ended before the requested interval.");
    }
    processedSeconds = samples / WHISPER_SAMPLE_RATE;
    decodedEnd = (window.first + samples) / WHISPER_SAMPLE_RATE;
  }

  const segmentRecords = records.slice(1, -1);
  if (segmentRecords.length !== done.count || segmentRecords.length > MAX_ASR_SEGMENTS) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR segment count was invalid.");
  }

  const segments: SubtitleBodyItem[] = [];
  let previousStart = -1;
  let totalChars = 0;
  for (const record of segmentRecords) {
    if (
      !hasExactKeys(record, ["type", "start", "end", "text"]) ||
      record.type !== "segment" ||
      typeof record.start !== "number" ||
      !Number.isFinite(record.start) ||
      record.start < (window?.offsetSeconds ?? 0) ||
      typeof record.end !== "number" ||
      !Number.isFinite(record.end) ||
      record.end < record.start ||
      record.end > decodedEnd ||
      record.start < previousStart ||
      typeof record.text !== "string" ||
      record.text.length === 0 ||
      record.text.length > 10_000
    ) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR segment data was invalid.");
    }
    previousStart = record.start;
    totalChars += record.text.length;
    if (totalChars > MAX_ASR_TRANSCRIPT_CHARS) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR transcript exceeded its text limit.");
    }
    segments.push({
      from: record.start,
      to: record.end,
      content: sanitizeRemoteText(record.text),
    });
  }

  return {
    language: typeof meta.language === "string" ? meta.language : undefined,
    ...(processedSeconds !== undefined && { processedSeconds }),
    segments,
  };
}

function killManagedRuntimeTree(child: ReturnType<typeof spawn>): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Fall through to the direct child.
    }
  }
  child.kill("SIGKILL");
}

function observeRuntimeProgress(
  onProgress: AsrProgressObserver,
  durationSeconds: number | undefined,
  offsetSeconds = 0,
) {
  const startedAt = Date.now();
  const heartbeat = () => onProgress({ stage: "model_load", elapsedMs: Date.now() - startedAt });
  heartbeat();
  const timer = setInterval(heartbeat, ASR_PROGRESS_INTERVAL_MS);
  const stop = () => clearInterval(timer);
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  let sawMeta = false;
  let segmentCount = 0;

  const scan = (chunk: Buffer) => {
    const lines = (remainder + decoder.write(chunk)).split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object" || !("type" in record)) continue;
      if (!sawMeta && record.type === "meta") {
        sawMeta = true;
        stop();
        onProgress({ stage: "transcribing", segmentCount, endSeconds: 0, durationSeconds });
      } else if (sawMeta && record.type === "segment" && "end" in record &&
        typeof record.end === "number" && Number.isFinite(record.end) && record.end >= 0
      ) {
        segmentCount += 1;
        onProgress({ stage: "transcribing", segmentCount, endSeconds: Math.max(0, record.end - offsetSeconds), durationSeconds });
      }
    }
  };

  return { scan, stop };
}

interface RuntimeOptions {
  spawnFn?: typeof spawn;
  timeoutMs?: number;
  signal?: AbortSignal;
  durationSeconds?: number;
  window?: RecognitionWindow;
  maxAudioSeconds?: number;
  onProgress?: AsrProgressObserver;
}

export async function runManagedAsrRuntime(
  pythonExecutable: string,
  modelPath: string,
  audioPath: string,
  options: RuntimeOptions & { executionProfile: AsrExecutionProfile; profile?: "mandarin"; range?: RecognitionRange },
): Promise<AsrTranscriptionResult> {
  const executionProfile = resolveExecutionProfile(
    options.executionProfile.device,
    options.executionProfile.computeType,
  );
  if (executionProfile === undefined) {
    throw new AsrError("ASR_NOT_READY", "The ASR execution profile is not allowlisted.");
  }
  const window = recognitionWindow(options.range, options.durationSeconds ?? 0);
  const script = options.profile || options.range ? WINDOWED_WHISPER_SCRIPT : CLASSIC_WHISPER_SCRIPT;
  return runPython(pythonExecutable, [
    "-I", "-c", PYTHON_LIMITS + script,
    modelPath, audioPath, executionProfile.device, executionProfile.computeType,
    ...(options.range ? [String(window.first), String(window.limit), options.profile ?? "auto"] : []),
  ], { ...options, durationSeconds: window.seconds, window });
}

export function runNano(
  config: NanoEnvironment, audioPath: string, options: RuntimeOptions, probe = false,
) {
  return runPython(config.python, [
    "-IB", "-c", PYTHON_LIMITS + NANO_SCRIPT, config.directory, audioPath,
    config.device, "30", probe ? "probe" : "transcribe",
  ], { ...options, window: recognitionWindow(undefined, probe ? 1 : options.durationSeconds ?? 0) }, path.dirname(audioPath));
}

function runPython(
  pythonExecutable: string, args: string[], options: RuntimeOptions, scratch?: string,
): Promise<AsrTranscriptionResult> {
  return new Promise((resolve, reject) => {
    const signal = getOperationSignal(options.signal);
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }
    const spawnFn = options.spawnFn ?? spawn;
    const env = buildAsrRuntimeEnv(process.env);
    if (options.maxAudioSeconds !== undefined) {
      const seconds = Math.min(MAX_ASR_DURATION_SECONDS, options.maxAudioSeconds);
      env.ASR_INPUT_SAMPLE_BUDGET = String(Math.floor(seconds * WHISPER_SAMPLE_RATE));
    }
    if (scratch) Object.assign(env, {
      HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
      HF_HOME: scratch, HF_HUB_DISABLE_TELEMETRY: "1", XDG_CACHE_HOME: scratch, TORCH_HOME: scratch,
      TORCH_FORCE_WEIGHTS_ONLY_LOAD: "1", MODELSCOPE_CACHE: scratch, CUDA_CACHE_PATH: scratch,
    });
    const child = spawnFn(
      pythonExecutable, args,
      {
        env,
        cwd: scratch,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      },
    );
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    const progress = options.onProgress
      ? observeRuntimeProgress(options.onProgress, options.durationSeconds, options.window?.offsetSeconds)
      : undefined;
    let timedOut = false;
    let overflowed = false;
    let aborted = false;
    let settled = false;

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const finishResolve = (result: AsrTranscriptionResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      progress?.stop();
      killManagedRuntimeTree(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      progress?.stop();
      killManagedRuntimeTree(child);
    }, options.timeoutMs ?? ASR_TRANSCRIPTION_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_ASR_STDOUT_BYTES) {
        overflowed = true;
        progress?.stop();
        killManagedRuntimeTree(child);
        return;
      }
      stdout.push(Buffer.from(chunk));
      if (!aborted && !timedOut) progress?.scan(chunk);
    });
    child.stderr?.resume();
    child.once("error", (error) => {
      clearTimeout(timer);
      progress?.stop();
      signal?.removeEventListener("abort", onAbort);
      finishReject(new AsrError(
        "ASR_TRANSCRIPTION_FAILED",
        `The managed ASR process could not start (${error.name}).`,
        true,
      ));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      progress?.stop();
      signal?.removeEventListener("abort", onAbort);
      if (aborted || signal?.aborted) {
        finishReject(createAbortError());
        return;
      }
      if (timedOut) {
        finishReject(new AsrError(
          "ASR_TRANSCRIPTION_TIMEOUT",
          "Managed ASR exceeded the 30-minute time limit.",
          true,
        ));
        return;
      }
      if (overflowed) {
        finishReject(new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output exceeded its limit."));
        return;
      }
      if (scratch && (code === 41 || code === 42)) {
        finishReject(new AsrError("ASR_NOT_READY", "FunASR dependencies or requested device unavailable."));
        return;
      }
      if (code === 46 && options.maxAudioSeconds !== undefined) {
        finishReject(new AsrError("ASR_BUDGET_EXCEEDED", "Decoded audio exceeds the automatic recognition budget."));
        return;
      }
      if (code === 45 && options.window) {
        finishReject(new AsrError("ASR_AUDIO_UNAVAILABLE", "Cannot map audio timestamps to the requested interval."));
        return;
      }
      if (code === 43 || code === 44) {
        finishReject(new AsrError(code === 43 ? "ASR_LIMIT_EXCEEDED" : "ASR_OUTPUT_INVALID", "Invalid ASR data."));
        return;
      }
      if (code !== 0) {
        finishReject(new AsrError(
          "ASR_TRANSCRIPTION_FAILED",
          `Managed ASR exited unsuccessfully (code ${code ?? "unknown"}).`,
          true,
        ));
        return;
      }
      try {
        finishResolve(parseAsrNdjson(Buffer.concat(stdout).toString("utf8"), options.window));
      } catch (error) {
        finishReject(error);
      }
    });
  });
}

export async function createAsrTempDir(prefix: string): Promise<string> {
  if (prefix !== ASR_TEMP_PREFIX) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Refused an unsafe ASR temporary-directory prefix.",
    );
  }
  const tempDir = path.resolve(await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix)));
  if (!isAsrRequestTempDir(tempDir)) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Failed to create a safe ASR temporary directory.",
    );
  }
  createdAsrTempDirs.add(tempDir);
  return tempDir;
}

export async function cleanupAsrTempDir(tempDir: string): Promise<void> {
  const tempRoot = path.resolve(os.tmpdir());
  const target = path.resolve(tempDir);
  if (
    path.dirname(target) !== tempRoot ||
    !isAsrRequestTempDir(target) ||
    !createdAsrTempDirs.has(target) ||
    target === tempRoot
  ) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Refused unsafe ASR temporary-directory cleanup.",
    );
  }
  try {
    const stat = await fs.promises.lstat(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new AsrError(
        "ASR_TRANSCRIPTION_FAILED",
        "Refused unsafe ASR temporary-directory cleanup.",
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      createdAsrTempDirs.delete(target);
      return;
    }
    throw error;
  }
  await fs.promises.rm(target, { recursive: true, force: true });
  createdAsrTempDirs.delete(target);
}

type LegacyMigrationResult = {
  executionProfile: AsrExecutionProfile;
  failureCategory?: AsrFailureCategory;
};

async function migrateInstalledState(paths: AsrPaths, state: AsrState, signal?: AbortSignal) {
  let release;
  try {
    release = acquireAsrInstallLock(paths.root);
  } catch {
    throw new AsrError("ASR_BUSY", "Cannot lock the ASR installation for migration.", true);
  }
  const checkSelection = () => {
    const selected = readAsrProvider(paths);
    if (selected.kind !== "faster-whisper" || selected.ownership ||
        selected.state.version !== 1 || selected.state.modelKey !== state.modelKey) {
      throw new AsrError("ASR_NOT_READY", "ASR selection changed during migration. Retry with the current provider.");
    }
  };
  try {
    checkSelection();
    return await migrateLegacyAsrState(paths, state, { checkSelection }, signal);
  } finally {
    release();
  }
}

export async function migrateLegacyAsrState(
  paths: AsrPaths,
  state: AsrState,
  dependencies: {
    verifyReadiness?: (
      paths: AsrPaths,
      signal?: AbortSignal,
    ) => Promise<LegacyMigrationResult>;
    writeState?: typeof writeAsrState;
    checkSelection?: () => void;
    logResult?: (result: LegacyMigrationResult) => void;
  } = {},
  signal?: AbortSignal,
): Promise<AsrExecutionProfile> {
  if (
    state.kind !== "ready" ||
    state.version !== 1 ||
    state.modelKey === undefined ||
    state.executionProfile !== undefined ||
    state.deviceReadiness !== "migration_pending" ||
    state.migrationStatus !== "pending"
  ) {
    throw new AsrError(
      "ASR_NOT_READY",
      "Local ASR is not eligible for automatic device migration. Run setup, then inspect doctor --json.",
    );
  }

  const verifyReadiness = dependencies.verifyReadiness ??
    ((currentPaths: AsrPaths, operationSignal?: AbortSignal) =>
      verifyInstalledDeviceReadiness(currentPaths, "auto", operationSignal));
  const writeState = dependencies.writeState ?? writeAsrState;
  const logResult = dependencies.logResult ?? ((result: LegacyMigrationResult) => {
    const data = {
      executionProfile: `${result.executionProfile.device}/${result.executionProfile.computeType}`,
      ...(result.failureCategory === undefined
        ? {}
        : { failureCategory: result.failureCategory }),
    };
    if (result.failureCategory === undefined) {
      logger.info("Legacy ASR state migrated to the verified device profile.", data, { type: "asr-migration" });
    } else {
      logger.warn("Legacy ASR state migrated to the verified CPU fallback profile.", data, { type: "asr-migration" });
    }
  });

  throwIfAborted(signal);
  let result: LegacyMigrationResult;
  try {
    result = await verifyReadiness(paths, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    if (error instanceof AsrReadinessError) {
      throw new AsrError(
        "ASR_TRANSCRIPTION_FAILED",
        `Local ASR device verification failed (${error.device ?? "unknown"}: ${error.category}). Run setup to retry.`,
        true,
      );
    }
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Local ASR device verification failed. Run setup to retry.",
      true,
    );
  }
  throwIfAborted(signal);
  dependencies.checkSelection?.();

  try {
    writeState(paths.stateFile, state.modelKey, result);
  } catch {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Local ASR readiness was verified but its state could not be saved. Run setup to retry.",
      true,
    );
  }
  logResult(result);
  return result.executionProfile;
}

export async function transcribeVideoPart(
  request: AsrTranscriptionRequest,
  dependencies: AsrTranscriptionDependencies = {},
  callerSignal?: AbortSignal,
  onProgress?: AsrProgressObserver,
): Promise<(AsrTranscriptionResult & { asr: AsrProvenance }) | null> {
  const signal = getOperationSignal(callerSignal);
  throwIfAborted(signal);
  if (activeTranscriptions >= 1) {
    throw new AsrError(
      "ASR_BUSY",
      "Another ASR transcription is already active. Retry after it finishes.",
      true,
    );
  }
  activeTranscriptions += 1;

  const getPlayback = dependencies.getPlayback ??
    (
      async (bvid: string, cid: number, operationSignal?: AbortSignal) =>
        await getPlaybackAudioSet(
          bvid,
          cid,
          undefined,
          operationSignal,
        )
    );
  const createTempDir = dependencies.createTempDir ?? createAsrTempDir;
  const removeTempDir = dependencies.removeTempDir ?? cleanupAsrTempDir;
  const downloadAudio = dependencies.downloadAudio ??
    (
      async (
        candidates: PlaybackAudioCandidate[],
        destination: string,
        operationSignal?: AbortSignal,
      ) => await downloadPlaybackAudio(
        candidates,
        destination,
        pinnedHttpsFetch,
        ASR_DOWNLOAD_TIMEOUT_MS,
        operationSignal,
        MAX_ASR_AUDIO_BYTES,
        onProgress,
      )
    );
  const migrateLegacyState = dependencies.migrateLegacyState ?? migrateInstalledState;
  let tempDir: string | undefined;
  type Recognition = AsrTranscriptionResult & { asr: AsrProvenance };
  let result: Recognition;
  let measured: { identity: string; audioSeconds: number; elapsedMs: number } | undefined;

  try {
    assertDuration(request.durationSeconds);
    throwIfAborted(signal);
    const readProvider = () => readAsrProvider(dependencies.getPaths?.(), dependencies.getState);
    const provider = dependencies.provider ?? readProvider();
    const { range } = request;
    if (range && provider.kind !== "faster-whisper") {
      throw new AsrError("ASR_RANGE_UNSUPPORTED", "This provider cannot limit recognition to a range.");
    }
    const window = range && recognitionWindow(range, request.durationSeconds);
    const workSeconds = window?.seconds ?? request.durationSeconds;
    const identity = providerIdentity(provider);
    const { automatic } = dependencies;
    const timeoutMs = automatic ? AUTOMATIC_RECOGNITION_MS : undefined;
    const maxAudioSeconds = automatic ? budget.maxAudioSeconds(identity) : undefined;
    const checkPermission = (seconds = workSeconds) => {
      if (!automatic) return;
      if (readPreset() !== automatic) throw createAbortError();
      if (!budget.permits(identity, seconds)) {
        throw new AsrError("ASR_BUDGET_EXCEEDED", "Automatic recognition exceeds the local budget.");
      }
    };
    let migrated: string | undefined;
    let verifyExternal: (() => Promise<boolean>) | undefined;
    let recognize: (file: string) => Promise<Recognition>;
    if (provider.kind === "service") {
      const key = serviceKey(provider);
      recognize = async (file) => {
        if (serviceKey(provider) !== key) throw new AsrError("ASR_NOT_READY", "Service credential changed.");
        onProgress?.({ stage: "transcribing", segmentCount: 0, endSeconds: 0, durationSeconds: request.durationSeconds });
        return transcribeService(provider, file, request.durationSeconds, { signal, timeoutMs });
      };
    } else if (provider.kind === "funasr") {
      verifyExternal = () => verifyNano(provider, signal);
      const asr: AsrProvenance = {
        provider: "funasr", ownership: "user", model: "Fun-ASR-Nano-2512",
        device: provider.device, timing: "fixed_window", window_seconds: 30,
      };
      recognize = async (file) => ({
        ...await runNano(provider, file, { signal, timeoutMs, maxAudioSeconds, onProgress, durationSeconds: request.durationSeconds }), asr,
      });
    } else {
      const { paths, state } = provider;
      if (state.kind !== "ready" || !state.modelKey) {
        throw new AsrError(
          "ASR_NOT_READY",
          "Local ASR is not ready. Run `npx -y @xzxzzx/bilibili-mcp@latest setup`, then inspect `doctor --json`.",
        );
      }
      let executionProfile = state.executionProfile !== undefined &&
        state.deviceReadiness === "ready" &&
        state.migrationStatus === "completed"
        ? resolveExecutionProfile(
            state.executionProfile.device,
            state.executionProfile.computeType,
          )
        : undefined;
      if (
        executionProfile === undefined &&
        state.executionProfile === undefined &&
        state.deviceReadiness === "migration_pending" &&
        state.migrationStatus === "pending"
      ) {
        checkPermission();
        executionProfile = await migrateLegacyState(paths, state, signal);
        throwIfAborted(signal);
        migrated = providerIdentity(provider, executionProfile);
        dependencies.onMigrated?.(migrated);
      }
      if (executionProfile === undefined) {
        throw new AsrError(
          "ASR_NOT_READY",
          "Local ASR has no verified execution profile. Run setup, then inspect doctor --json.",
        );
      }

      const model = state.modelKey;
      if (provider.ownership) verifyExternal = () => verifyWeights(paths.model, model, signal);
      const asr: AsrProvenance = {
        provider: provider.kind, model: state.modelKey, device: executionProfile.device, timing: "speech_segment",
        ...(state.profile && { profile: state.profile }),
        ...(provider.ownership && { ownership: provider.ownership }),
      };
      const profile = executionProfile;
      recognize = async (file) => {
        const track = await (dependencies.runRuntime
          ? dependencies.runRuntime(venvPythonExe(paths.venv), paths.model, file, profile, signal, range)
          : runManagedAsrRuntime(venvPythonExe(paths.venv), paths.model, file, {
              executionProfile: profile, profile: state.profile, signal, timeoutMs, maxAudioSeconds,
              durationSeconds: request.durationSeconds, range, onProgress,
            }));
        if (range) asr.coverage = range;
        if (range || track.processedSeconds !== undefined) asr.processed_seconds = track.processedSeconds ?? workSeconds;
        return { ...track, asr };
      };
    }
    const checkAssets = async () => {
      if (verifyExternal && !await verifyExternal().catch(() => false)) {
        throwIfAborted(signal);
        throw new AsrError("ASR_NOT_READY", "External ASR files changed. Recheck with setup --asr.");
      }
    };
    await checkAssets();
    checkPermission();
    const playback = await getPlayback(request.bvid, request.cid, signal);
    throwIfAborted(signal);
    if (playback.durationSeconds !== undefined) {
      assertDuration(playback.durationSeconds);
      if (!range) checkPermission(Math.max(request.durationSeconds, playback.durationSeconds));
    }
    if (playback.candidates.length === 0) {
      return null;
    }

    tempDir = await createTempDir(ASR_TEMP_PREFIX);
    throwIfAborted(signal);
    const audioPath = path.join(tempDir, "audio.m4a");
    checkPermission();
    onProgress?.({ stage: "download", receivedBytes: 0 });
    await downloadAudio(playback.candidates, audioPath, signal);
    throwIfAborted(signal);
    await checkAssets();
    throwIfAborted(signal);
    const current = providerIdentity(readProvider());
    if (current !== identity && current !== migrated) {
      throw new AsrError("ASR_NOT_READY", "Local ASR selection changed during download. Retry with the current provider.");
    }
    checkPermission();
    const started = performance.now();
    try {
      result = await recognize(audioPath);
    } catch (error) {
      if (automatic && error instanceof AsrError && error.code === "ASR_TRANSCRIPTION_TIMEOUT") {
        throw new AsrError("ASR_BUDGET_EXCEEDED", "Automatic recognition reached its time limit.");
      }
      throw error;
    }
    if (result.segments.length || result.text) {
      measured = {
        identity: migrated ?? identity, elapsedMs: performance.now() - started,
        audioSeconds: result.processedSeconds ?? Math.min(workSeconds, playback.durationSeconds ?? workSeconds),
      };
    }
  } finally {
    try {
      if (tempDir !== undefined) {
        await removeTempDir(tempDir);
      }
    } finally {
      activeTranscriptions -= 1;
    }
  }
  throwIfAborted(signal);
  if (measured) budget.record(measured.identity, measured.audioSeconds, measured.elapsedMs);
  onProgress?.({ stage: "complete" });
  return result;
}
