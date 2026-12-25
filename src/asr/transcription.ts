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
import type { ChapterInfo, SubtitleBodyItem } from "../bilibili/types.js";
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
import { credentialManager, type CredentialScope } from "../utils/credentials.js";
import { AsrError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import {
  SessionAudioStaging,
  type SessionAudioStagingOptions,
  type StagedAudioKey,
  type StagedAudioLease,
} from "./audio-staging.js";
import {
  EphemeralAsrWorker,
  type AsrLimitation,
  type EphemeralAsrWorkerOptions,
  type WorkerEngineSpec,
  type WorkerReservation,
  type WorkerState,
  type WorkerTranscribeOutput,
} from "./worker.js";
import {
  AsrReadinessError,
  acquireAsrInstallLock,
  buildAsrChildEnv,
  verifyInstalledDeviceReadiness,
} from "./installer.js";
import {
  RETIRED_FUNASR_GUIDANCE_EN,
  resolveExecutionProfile,
  venvPythonExe,
  writeAsrState,
  type AsrPaths,
  type AsrExecutionProfile,
  type AsrFailureCategory,
  type AsrState,
} from "./state.js";
import { readPreset, verifyImportedModel } from "./selection.js";
import { sanitizeContextualBiasingPrompt } from "./biasing.js";
import { collectAsrLimitations } from "./limitations.js";
import {
  AUTOMATIC_RECOGNITION_MS,
  buildBudgetExceededDetails,
  permitsSmartBudget,
  smartPreDownloadCapSeconds,
} from "./policy.js";
import { serviceKey } from "./service-config.js";
import { transcribeService } from "./service.js";
import { recognitionWindow, WHISPER_SAMPLE_RATE, WHISPER_SCRIPT, type RecognitionRange } from "./whisper.js";
import {
  providerBiasingCapability,
  providerIdentity,
  readAsrProvider,
  type AsrProvenance,
  type AsrProvider,
} from "./provider.js";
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
  activeSpeechSeconds?: number;
  limitations?: readonly AsrLimitation[];
  text?: string;
  language?: string;
  segments: SubtitleBodyItem[];
}

export interface AsrTranscriptionRequest {
  bvid: string;
  cid: number;
  durationSeconds: number;
  range?: RecognitionRange;
  biasingPrompt?: string;
  chapters?: readonly ChapterInfo[];
  maxActiveSpeechSeconds?: number;
}

export interface AsrSessionTestOptions {
  worker?: EphemeralAsrWorkerOptions;
  staging?: SessionAudioStagingOptions;
}

export interface AsrSessionStatus {
  activeTranscriptions: number;
  workerState: WorkerState;
  workerPid: number | undefined;
  stagedKey: StagedAudioKey | undefined;
  stageDir: string | undefined;
}

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface AsrTranscriptionDependencies {
  provider?: AsrProvider;
  automatic?: "smart";
  onMigrated?: (identity: string) => void;
  worker?: EphemeralAsrWorker;
  staging?: SessionAudioStaging;
  scopeFingerprint?: string;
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
let activeFlightSettled: Promise<void> | null = null;
let defaultWorker: EphemeralAsrWorker | null = null;
let defaultStaging: SessionAudioStaging | null = null;
let defaultWorkerOptions: EphemeralAsrWorkerOptions | undefined;
let defaultStagingOptions: SessionAudioStagingOptions | undefined;
const liveWorkers = new Set<EphemeralAsrWorker>();
const liveStagings = new Set<SessionAudioStaging>();
const activeDisposals = new Set<Promise<void>>();

let sessionHooksRegistered = false;

function cleanupAsrTempDirsSync(): void {
  const tempRoot = path.resolve(os.tmpdir());
  for (const dir of [...createdAsrTempDirs]) {
    const target = path.resolve(dir);
    createdAsrTempDirs.delete(dir);
    if (
      path.dirname(target) !== tempRoot ||
      !isAsrRequestTempDir(target) ||
      target === tempRoot
    ) {
      continue;
    }
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    } catch {
      continue;
    }
  }
}

function waitForActiveFlight(timeoutMs: number): Promise<void> {
  const pending = activeFlightSettled;
  if (pending === null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    void pending.then(finish, finish);
  });
}

function formatScopeFingerprint(scope: CredentialScope): string {
  return `${scope.fingerprint}#${scope.revision}`;
}

function ensureSessionHooks(): void {
  if (sessionHooksRegistered) return;
  sessionHooksRegistered = true;
  credentialManager.onScopeChange((scope) => {
    const fingerprint = formatScopeFingerprint(scope);
    for (const worker of [...liveWorkers]) {
      void worker.invalidateForScope(fingerprint);
    }
    for (const staging of [...liveStagings]) {
      void staging.invalidateForScope(fingerprint);
    }
  });
  process.once("exit", () => {
    disposeAsrSessionSync();
  });
}

function getSessionWorker(): EphemeralAsrWorker {
  ensureSessionHooks();
  if (defaultWorker === null) {
    defaultWorker = new EphemeralAsrWorker(defaultWorkerOptions);
    liveWorkers.add(defaultWorker);
  }
  return defaultWorker;
}

function getSessionStaging(): SessionAudioStaging {
  ensureSessionHooks();
  if (defaultStaging === null) {
    defaultStaging = new SessionAudioStaging(defaultStagingOptions);
    liveStagings.add(defaultStaging);
  }
  return defaultStaging;
}

export async function disposeAsrSession(): Promise<void> {
  const worker = defaultWorker;
  const staging = defaultStaging;
  defaultWorker = null;
  defaultStaging = null;

  if (worker !== null || staging !== null) {
    const task = (async () => {
      try {
        if (worker !== null) {
          try {
            await worker.dispose();
          } finally {
            if (worker.getState() === "stopped" && worker.getActivePid() === undefined) {
              liveWorkers.delete(worker);
            }
          }
        }
        await waitForActiveFlight(500);
      } finally {
        if (staging !== null) {
          try {
            await staging.dispose();
          } finally {
            if (staging.getStageDir() === undefined) {
              liveStagings.delete(staging);
            }
          }
        }
      }
    })();
    activeDisposals.add(task);
    try {
      await task;
    } finally {
      activeDisposals.delete(task);
    }
  }

  if (activeDisposals.size > 0) {
    await Promise.allSettled([...activeDisposals]);
  }
}

export function disposeAsrSessionSync(): void {
  defaultWorker = null;
  defaultStaging = null;
  for (const worker of [...liveWorkers]) {
    worker.disposeSync();
    liveWorkers.delete(worker);
  }
  for (const staging of [...liveStagings]) {
    staging.disposeSync();
    liveStagings.delete(staging);
  }
  cleanupAsrTempDirsSync();
}

export async function resetAsrSession(options?: AsrSessionTestOptions): Promise<void> {
  await disposeAsrSession();
  defaultWorkerOptions = options?.worker;
  defaultStagingOptions = options?.staging;
}

export function getAsrSessionStatus(): AsrSessionStatus {
  return {
    activeTranscriptions,
    workerState: defaultWorker?.getState() ?? "stopped",
    workerPid: defaultWorker?.getActivePid(),
    stagedKey: defaultStaging?.getActiveKey(),
    stageDir: defaultStaging?.getStageDir(),
  };
}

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
    "HF_HUB_DISABLE_TELEMETRY",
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
    const response = await fetchFn(currentUrl, {
      method: "GET",
      headers: {
        "User-Agent": config.userAgent,
        Referer: config.referer,
        Accept: "audio/mp4,audio/*;q=0.9,application/octet-stream;q=0.5",
      },
      redirect: "manual",
      signal,
    });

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
      "All attempted temporary audio paths failed to connect through standard Fake-IP.",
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

const ALLOWED_NDJSON_LIMITATIONS = new Set<string>(["repetition_loop", "empty_speech"]);

function hasAllowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  for (const key of required) {
    if (!(key in value)) return false;
  }
  const allowed = new Set([...required, ...optional]);
  return keys.every((key) => allowed.has(key));
}

function parseOptionalLimitations(raw: unknown): AsrLimitation[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > ALLOWED_NDJSON_LIMITATIONS.size) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR limitations were invalid.");
  }
  const limitations: AsrLimitation[] = [];
  const seen = new Set<AsrLimitation>();
  for (const item of raw) {
    if (typeof item !== "string" || !ALLOWED_NDJSON_LIMITATIONS.has(item)) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR limitations were invalid.");
    }
    const typed = item as AsrLimitation;
    if (seen.has(typed)) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR limitations were invalid.");
    }
    seen.add(typed);
    limitations.push(typed);
  }
  return limitations;
}

  const done = records.at(-1)!;
  if (
    !hasAllowedKeys(
      done,
      window ? ["type", "count", "samples"] : ["type", "count"],
      ["active_speech_seconds", "limitations"],
    ) ||
    done.type !== "done" ||
    typeof done.count !== "number" ||
    !Number.isInteger(done.count) ||
    done.count < 0
  ) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR completion record was invalid.");
  }

  let activeSpeechSeconds: number | undefined;
  if (done.active_speech_seconds !== undefined && done.active_speech_seconds !== null) {
    if (
      typeof done.active_speech_seconds !== "number" ||
      !Number.isFinite(done.active_speech_seconds) ||
      done.active_speech_seconds < 0 ||
      done.active_speech_seconds > MAX_ASR_DURATION_SECONDS + 1
    ) {
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR active speech duration was invalid.");
    }
    activeSpeechSeconds = done.active_speech_seconds;
  }
  const parsedLimitations = parseOptionalLimitations(done.limitations);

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
    ...(activeSpeechSeconds !== undefined && { activeSpeechSeconds }),
    ...(parsedLimitations && parsedLimitations.length > 0 && { limitations: parsedLimitations }),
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
  maxActiveSpeechSeconds?: number;
  biasingPrompt?: string;
  onProgress?: AsrProgressObserver;
}

export async function runManagedAsrRuntime(
  pythonExecutable: string,
  modelPath: string,
  audioPath: string,
  options: RuntimeOptions & { executionProfile: AsrExecutionProfile; range?: RecognitionRange },
): Promise<AsrTranscriptionResult> {
  const executionProfile = resolveExecutionProfile(
    options.executionProfile.device,
    options.executionProfile.computeType,
  );
  if (executionProfile === undefined) {
    throw new AsrError("ASR_NOT_READY", "The ASR execution profile is not allowlisted.");
  }
  const window = recognitionWindow(options.range, options.durationSeconds ?? 0);
  return runPython(pythonExecutable, [
    "-I", "-c", PYTHON_LIMITS + WHISPER_SCRIPT,
    modelPath, audioPath, executionProfile.device, executionProfile.computeType,
    ...(options.range ? [String(window.first), String(window.limit)] : []),
  ], { ...options, durationSeconds: window.seconds, window });
}

function runPython(
  pythonExecutable: string, args: string[], options: RuntimeOptions,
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
    if (options.maxActiveSpeechSeconds !== undefined) {
      const seconds = Math.min(MAX_ASR_DURATION_SECONDS, options.maxActiveSpeechSeconds);
      env.ASR_MAX_ACTIVE_SPEECH_SAMPLES = String(Math.floor(seconds * WHISPER_SAMPLE_RATE));
    }
    const safeBiasingPrompt = sanitizeContextualBiasingPrompt(options.biasingPrompt);
    if (safeBiasingPrompt) {
      env.ASR_BIASING_PROMPT = safeBiasingPrompt;
    }
    const child = spawnFn(
      pythonExecutable, args,
      {
        env,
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
      if (
        code === 46 &&
        (options.maxAudioSeconds !== undefined || options.maxActiveSpeechSeconds !== undefined)
      ) {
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
  await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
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

function startModelLoadHeartbeat(onProgress?: AsrProgressObserver): () => void {
  if (!onProgress) return () => {};
  const startedAt = Date.now();
  onProgress({ stage: "model_load", elapsedMs: 0 });
  const timer = setInterval(() => {
    onProgress({ stage: "model_load", elapsedMs: Date.now() - startedAt });
  }, ASR_PROGRESS_INTERVAL_MS);
  timer.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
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
  let resolveActiveFlight!: () => void;
  const currentFlight = new Promise<void>((resolve) => {
    resolveActiveFlight = resolve;
  });
  activeFlightSettled = currentFlight;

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
  let stagedLease: StagedAudioLease | undefined;
  let reservation: WorkerReservation | undefined;
  type Recognition = AsrTranscriptionResult & { asr: AsrProvenance };
  let result: Recognition;

  try {
    assertDuration(request.durationSeconds);
    throwIfAborted(signal);
    const worker = dependencies.worker ?? getSessionWorker();
    const staging = dependencies.staging ?? getSessionStaging();
    const initialScope = dependencies.scopeFingerprint === undefined
      ? credentialManager.getCredentialScope()
      : undefined;
    const scopeFingerprint = dependencies.scopeFingerprint ?? formatScopeFingerprint(initialScope!);
    const assertSameScope = () => {
      if (
        initialScope !== undefined &&
        credentialManager.getCredentialScope() !== initialScope
      ) {
        throw createAbortError();
      }
    };
    const readProvider = () => readAsrProvider(dependencies.getPaths?.(), dependencies.getState);
    const provider = dependencies.provider ?? readProvider();
    if (provider.kind === "retired_funasr") {
      await worker.invalidate("provider_changed");
      throw new AsrError("ASR_NOT_READY", RETIRED_FUNASR_GUIDANCE_EN, false, "retired_funasr");
    }
    const { range } = request;
    if (range && provider.kind !== "faster-whisper") {
      await worker.invalidate("provider_changed");
      throw new AsrError("ASR_RANGE_UNSUPPORTED", "This provider cannot limit recognition to a range.");
    }
    const window = range && recognitionWindow(range, request.durationSeconds);
    const workSeconds = window?.seconds ?? request.durationSeconds;
    const identity = providerIdentity(provider);
    const capability = providerBiasingCapability(provider);
    const effectiveBiasingPrompt = capability === "none"
      ? undefined
      : sanitizeContextualBiasingPrompt(request.biasingPrompt);
    const { automatic } = dependencies;
    const timeoutMs = automatic ? AUTOMATIC_RECOGNITION_MS : undefined;
    const makeBudgetError = (
      capSeconds: number,
      requestedSeconds: number,
      totalDurationSeconds: number,
      message: string,
    ) =>
      new AsrError(
        "ASR_BUDGET_EXCEEDED",
        message,
        false,
        undefined,
        buildBudgetExceededDetails({
          budgetSeconds: capSeconds,
          requestedSeconds,
          durationSeconds: totalDurationSeconds,
          chapters: request.chapters,
          range,
          supportsRange: provider.kind === "faster-whisper",
        }),
      );
    const checkPermission = (
      capSeconds: number,
      seconds = workSeconds,
      totalDurationSeconds = request.durationSeconds,
    ) => {
      if (!automatic) return;
      if (readPreset() !== automatic) throw createAbortError();
      if (!permitsSmartBudget(capSeconds, seconds)) {
        throw makeBudgetError(
          capSeconds,
          seconds,
          totalDurationSeconds,
          "Automatic recognition exceeds the Smart mode budget.",
        );
      }
    };
    const stagingKey: StagedAudioKey = {
      scopeFingerprint,
      bvid: request.bvid,
      cid: request.cid,
    };

    if (provider.kind === "service") {
      await worker.invalidate("provider_changed");
      const key = serviceKey(provider);
      const serviceCapSeconds = smartPreDownloadCapSeconds(provider);
      checkPermission(serviceCapSeconds);
      const playback = await getPlayback(request.bvid, request.cid, signal);
      throwIfAborted(signal);
      assertSameScope();
      const effectiveDuration = playback.durationSeconds !== undefined
        ? Math.max(request.durationSeconds, playback.durationSeconds)
        : request.durationSeconds;
      if (playback.durationSeconds !== undefined) {
        assertDuration(playback.durationSeconds);
        checkPermission(serviceCapSeconds, effectiveDuration, effectiveDuration);
      }
      if (playback.candidates.length === 0) {
        return null;
      }
      await staging.clear();
      tempDir = await createTempDir(ASR_TEMP_PREFIX);
      throwIfAborted(signal);
      const audioPath = path.join(tempDir, "audio.m4a");
      checkPermission(serviceCapSeconds, effectiveDuration, effectiveDuration);
      onProgress?.({ stage: "download", receivedBytes: 0 });
      await downloadAudio(playback.candidates, audioPath, signal);
      throwIfAborted(signal);
      assertSameScope();
      const current = providerIdentity(readProvider());
      if (current !== identity) {
        throw new AsrError("ASR_NOT_READY", "Local ASR selection changed during download. Retry with the current provider.");
      }
      checkPermission(serviceCapSeconds, effectiveDuration, effectiveDuration);
      if (serviceKey(provider) !== key) {
        throw new AsrError("ASR_NOT_READY", "Service credential changed.");
      }
      onProgress?.({ stage: "transcribing", segmentCount: 0, endSeconds: 0, durationSeconds: request.durationSeconds });
      try {
        result = await transcribeService(provider, audioPath, request.durationSeconds, {
          signal,
          timeoutMs,
          ...(capability === "prompt" && effectiveBiasingPrompt && { biasingPrompt: effectiveBiasingPrompt }),
        });
      } catch (error) {
        if (automatic && error instanceof AsrError && error.code === "ASR_TRANSCRIPTION_TIMEOUT") {
          throw makeBudgetError(
            serviceCapSeconds,
            workSeconds,
            effectiveDuration,
            "Automatic recognition reached its time limit.",
          );
        }
        throw error;
      }
    } else {
      const { paths, state } = provider;
      const model = state.importedModel ?? state.modelKey;
      if (state.kind !== "ready" || !model) {
        await worker.invalidate("provider_changed");
        throw new AsrError(
          "ASR_NOT_READY",
          "Local ASR is not ready. Run `npx -y @xzxzzx/bilibili-mcp@latest setup`, then inspect `doctor --json`.",
        );
      }
      let migrated: string | undefined;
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
        checkPermission(smartPreDownloadCapSeconds(provider));
        executionProfile = await migrateLegacyState(paths, state, signal);
        throwIfAborted(signal);
        migrated = providerIdentity(provider, executionProfile);
        dependencies.onMigrated?.(migrated);
      }
      if (executionProfile === undefined) {
        await worker.invalidate("provider_changed");
        throw new AsrError(
          "ASR_NOT_READY",
          "Local ASR has no verified execution profile. Run setup, then inspect doctor --json.",
        );
      }

      const tierCapSeconds = smartPreDownloadCapSeconds(provider, executionProfile);
      const maxAudioSeconds = automatic ? tierCapSeconds : undefined;
      const maxActiveSpeechSeconds = request.maxActiveSpeechSeconds ?? maxAudioSeconds;

      const verifyExternal = provider.ownership
        ? async () => verifyImportedModel(paths.model, provider.fingerprints)
        : undefined;
      const checkAssets = async () => {
        if (verifyExternal && !await verifyExternal().catch(() => false)) {
          throwIfAborted(signal);
          await worker.invalidate("provider_changed");
          throw new AsrError("ASR_NOT_READY", "External ASR files changed. Recheck with setup --asr.");
        }
      };

      await checkAssets();
      checkPermission(tierCapSeconds);

      if (dependencies.runRuntime) {
        const playback = await getPlayback(request.bvid, request.cid, signal);
        throwIfAborted(signal);
        assertSameScope();
        const effectiveDuration = playback.durationSeconds !== undefined
          ? Math.max(request.durationSeconds, playback.durationSeconds)
          : request.durationSeconds;
        if (playback.durationSeconds !== undefined) {
          assertDuration(playback.durationSeconds);
          if (!range) checkPermission(tierCapSeconds, effectiveDuration, effectiveDuration);
        }
        if (playback.candidates.length === 0) {
          return null;
        }
        tempDir = await createTempDir(ASR_TEMP_PREFIX);
        throwIfAborted(signal);
        const audioPath = path.join(tempDir, "audio.m4a");
        checkPermission(tierCapSeconds, range ? workSeconds : effectiveDuration, effectiveDuration);
        onProgress?.({ stage: "download", receivedBytes: 0 });
        await downloadAudio(playback.candidates, audioPath, signal);
        throwIfAborted(signal);
        assertSameScope();
        await checkAssets();
        throwIfAborted(signal);
        const current = providerIdentity(readProvider());
        if (current !== identity && current !== migrated) {
          throw new AsrError("ASR_NOT_READY", "Local ASR selection changed during download. Retry with the current provider.");
        }
        checkPermission(tierCapSeconds, range ? workSeconds : effectiveDuration, effectiveDuration);
        let track: AsrTranscriptionResult;
        try {
          track = await dependencies.runRuntime(
            venvPythonExe(paths.venv),
            paths.model,
            audioPath,
            executionProfile,
            signal,
            range,
          );
        } catch (error) {
          if (automatic && error instanceof AsrError && error.code === "ASR_TRANSCRIPTION_TIMEOUT") {
            throw makeBudgetError(
              tierCapSeconds,
              workSeconds,
              effectiveDuration,
              "Automatic recognition reached its time limit.",
            );
          }
          if (error instanceof AsrError && error.code === "ASR_BUDGET_EXCEEDED" && !error.details) {
            throw makeBudgetError(
              maxActiveSpeechSeconds ?? tierCapSeconds,
              workSeconds,
              effectiveDuration,
              error.message,
            );
          }
          throw error;
        }
        const limitations = collectAsrLimitations(track.segments, track.limitations, {
          activeSpeechSeconds: track.activeSpeechSeconds,
          text: track.text,
        });
        const asr: AsrProvenance = {
          provider: provider.kind,
          model,
          device: executionProfile.device,
          timing: "speech_segment",
          ...(provider.ownership && { ownership: provider.ownership }),
          ...(range && { coverage: range }),
          ...((range || track.processedSeconds !== undefined) && {
            processed_seconds: track.processedSeconds ?? workSeconds,
          }),
          ...(track.activeSpeechSeconds !== undefined && {
            active_speech_seconds: track.activeSpeechSeconds,
          }),
          ...(limitations.length > 0 && { limitations }),
        };
        result = {
          ...track,
          ...(limitations.length > 0 && { limitations }),
          asr,
        };
      } else {
        const effectiveIdentity = migrated ?? identity;
        const workerSpec: WorkerEngineSpec = {
          engine: "faster-whisper",
          providerIdentity: effectiveIdentity,
          scopeFingerprint,
          pythonExecutable: venvPythonExe(paths.venv),
          modelPath: paths.model,
          device: executionProfile.device,
          computeType: executionProfile.computeType,
        };

        let audioPath: string;
        let usedStagedAudio = false;
        let playbackDurationSeconds: number | undefined;

        stagedLease = await staging.acquireLease(stagingKey);
        throwIfAborted(signal);
        assertSameScope();

        if (stagedLease !== undefined) {
          usedStagedAudio = true;
          audioPath = stagedLease.audioPath;
          let reserveSettled = false;
          const reservePromise = worker.reserve(workerSpec, signal);
          void reservePromise.then(
            () => { reserveSettled = true; },
            () => { reserveSettled = true; },
          );
          await Promise.resolve();
          let stopModelLoad: (() => void) | undefined;
          if (!reserveSettled && !signal?.aborted) {
            stopModelLoad = startModelLoadHeartbeat(onProgress);
          }
          try {
            reservation = await reservePromise;
          } finally {
            stopModelLoad?.();
          }
        } else {
          const playback = await getPlayback(request.bvid, request.cid, signal);
          throwIfAborted(signal);
          assertSameScope();
          playbackDurationSeconds = playback.durationSeconds;
          const effectiveDuration = playback.durationSeconds !== undefined
            ? Math.max(request.durationSeconds, playback.durationSeconds)
            : request.durationSeconds;
          if (playback.durationSeconds !== undefined) {
            assertDuration(playback.durationSeconds);
            if (!range) checkPermission(tierCapSeconds, effectiveDuration, effectiveDuration);
          }
          if (playback.candidates.length === 0) {
            return null;
          }
          await staging.evictIfDifferentPart(stagingKey);
          throwIfAborted(signal);
          assertSameScope();
          tempDir = await createTempDir(ASR_TEMP_PREFIX);
          throwIfAborted(signal);
          assertSameScope();
          audioPath = path.join(tempDir, "audio.m4a");
          checkPermission(tierCapSeconds, range ? workSeconds : effectiveDuration, effectiveDuration);

          const overlapController = new AbortController();
          const unlinkOverlap = linkAbortSignal(signal, overlapController);
          const unsubscribeScope = dependencies.scopeFingerprint === undefined
            ? credentialManager.onScopeChange(() => {
                overlapController.abort(createAbortError());
              })
            : undefined;
          let stopModelLoad: (() => void) | undefined;
          let firstOverlapError: unknown;
          let hasFirstOverlapError = false;
          const recordOverlapFailure = (error: unknown) => {
            if (!hasFirstOverlapError) {
              hasFirstOverlapError = true;
              firstOverlapError = error;
            }
            overlapController.abort();
          };

          try {
            assertSameScope();
            onProgress?.({ stage: "download", receivedBytes: 0 });
            let reserveDone = false;
            const downloadTask = (async () => {
              try {
                await downloadAudio(playback.candidates, audioPath, overlapController.signal);
              } catch (error) {
                recordOverlapFailure(error);
                throw error;
              }
            })();
            const reserveTask = (async () => {
              try {
                const res = await worker.reserve(workerSpec, overlapController.signal);
                reserveDone = true;
                return res;
              } catch (error) {
                recordOverlapFailure(error);
                throw error;
              }
            })();
            downloadTask.catch(() => {});
            reserveTask.catch(() => {});

            void downloadTask.then(() => {
              if (!reserveDone && !overlapController.signal.aborted) {
                stopModelLoad = startModelLoadHeartbeat(onProgress);
              }
            }, () => {});
            void reserveTask.then(
              () => { stopModelLoad?.(); },
              () => { stopModelLoad?.(); },
            );

            const [downloadOutcome, reserveOutcome] = await Promise.allSettled([
              downloadTask,
              reserveTask,
            ]);
            stopModelLoad?.();
            if (reserveOutcome.status === "fulfilled") {
              reservation = reserveOutcome.value;
            }
            throwIfAborted(signal);
            assertSameScope();
            if (downloadOutcome.status === "rejected" || reserveOutcome.status === "rejected") {
              if (hasFirstOverlapError) {
                throw firstOverlapError;
              }
              if (downloadOutcome.status === "rejected") {
                throw downloadOutcome.reason;
              }
              throw reserveOutcome.status === "rejected"
                ? reserveOutcome.reason
                : new AsrError("ASR_TRANSCRIPTION_FAILED", "ASR preparation failed.", true);
            }
          } finally {
            stopModelLoad?.();
            unlinkOverlap();
            unsubscribeScope?.();
            overlapController.abort();
          }
        }

        throwIfAborted(signal);
        assertSameScope();
        await checkAssets();
        throwIfAborted(signal);
        assertSameScope();
        const current = providerIdentity(readProvider());
        if (current !== identity && current !== migrated) {
          await worker.invalidate("provider_changed");
          throw new AsrError(
            "ASR_NOT_READY",
            "Local ASR selection changed during download. Retry with the current provider.",
          );
        }
        const effectiveDuration = playbackDurationSeconds !== undefined
          ? Math.max(request.durationSeconds, playbackDurationSeconds)
          : request.durationSeconds;
        checkPermission(tierCapSeconds, range ? workSeconds : effectiveDuration, effectiveDuration);
        if (reservation === undefined) {
          throw new AsrError("ASR_NOT_READY", "Managed ASR worker reservation is unavailable.", true);
        }

        let workerOutput: WorkerTranscribeOutput;
        try {
          workerOutput = await reservation.transcribe({
            audioPath,
            durationSeconds: request.durationSeconds,
            range,
            maxAudioSeconds,
            maxActiveSpeechSeconds,
            ...(capability === "initial_prompt" && effectiveBiasingPrompt && {
              biasingPrompt: effectiveBiasingPrompt,
            }),
            timeoutMs: timeoutMs ?? ASR_TRANSCRIPTION_TIMEOUT_MS,
            signal,
            onProgress,
          });
        } catch (error) {
          assertSameScope();
          if (automatic && error instanceof AsrError && error.code === "ASR_TRANSCRIPTION_TIMEOUT") {
            throw makeBudgetError(
              tierCapSeconds,
              workSeconds,
              effectiveDuration,
              "Automatic recognition reached its time limit.",
            );
          }
          if (error instanceof AsrError && error.code === "ASR_BUDGET_EXCEEDED" && !error.details) {
            throw makeBudgetError(
              maxActiveSpeechSeconds ?? tierCapSeconds,
              workSeconds,
              effectiveDuration,
              error.message,
            );
          }
          throw error;
        }

        throwIfAborted(signal);
        assertSameScope();

        const limitations = collectAsrLimitations(
          workerOutput.segments,
          workerOutput.limitations,
          { activeSpeechSeconds: workerOutput.activeSpeechSeconds },
        );
        const asr: AsrProvenance = {
          provider: provider.kind,
          model,
          device: executionProfile.device,
          timing: "speech_segment",
          model_reused: workerOutput.diagnostics.modelReused,
          ...(provider.ownership && { ownership: provider.ownership }),
          ...(range && { coverage: range }),
          processed_seconds: workerOutput.processedSeconds,
          ...(workerOutput.activeSpeechSeconds !== undefined && {
            active_speech_seconds: workerOutput.activeSpeechSeconds,
          }),
          ...(limitations.length > 0 && { limitations }),
        };
        result = {
          segments: workerOutput.segments,
          ...(workerOutput.language !== undefined && { language: workerOutput.language }),
          processedSeconds: workerOutput.processedSeconds,
          ...(workerOutput.activeSpeechSeconds !== undefined && {
            activeSpeechSeconds: workerOutput.activeSpeechSeconds,
          }),
          ...(limitations.length > 0 && { limitations }),
          asr,
        };

        if (range !== undefined) {
          if (!usedStagedAudio) {
            assertSameScope();
            const promoted = await staging.promoteFromTemp(audioPath, stagingKey);
            if (
              promoted &&
              dependencies.scopeFingerprint === undefined &&
              credentialManager.getCredentialScope() !== initialScope
            ) {
              await staging.clearForWholePart(stagingKey);
              throw createAbortError();
            }
          }
        } else {
          await staging.clearForWholePart(stagingKey);
        }
      }
    }
  } finally {
    try {
      try {
        if (reservation !== undefined) {
          await reservation.release();
        }
      } finally {
        if (stagedLease !== undefined) {
          await stagedLease.release();
        }
      }
    } finally {
      try {
        if (tempDir !== undefined) {
          await removeTempDir(tempDir);
        }
      } finally {
        activeTranscriptions -= 1;
        if (activeFlightSettled === currentFlight) {
          activeFlightSettled = null;
        }
        resolveActiveFlight();
      }
    }
  }
  throwIfAborted(signal);
  onProgress?.({ stage: "complete" });
  return result;
}
