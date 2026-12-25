import { execFile, spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { MAX_ASR_DURATION_SECONDS } from "../bilibili/playback.js";
import type { SubtitleBodyItem } from "../bilibili/types.js";
import {
  createAbortError,
  getOperationSignal,
  throwIfAborted,
} from "../security/operation-context.js";
import { sanitizeRemoteText } from "../utils/bounded-text.js";
import { AsrError, ValidationError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { buildAsrChildEnv } from "./installer.js";
import {
  MAX_ASR_SEGMENTS,
  MAX_ASR_STDOUT_BYTES,
  MAX_ASR_TRANSCRIPT_CHARS,
} from "./limits.js";
import { collectAsrLimitations, type AsrLimitation } from "./limitations.js";
import type { AsrProgressObserver } from "./progress.js";
import {
  recognitionWindow,
  WHISPER_SAMPLE_RATE,
  WHISPER_WORKER_SCRIPT,
  type RecognitionRange,
} from "./whisper.js";

export type WorkerEngine = "faster-whisper" | "sherpa-onnx";
export type { AsrLimitation };
export type WorkerState = "stopped" | "starting" | "idle" | "reserved" | "busy";

export const WORKER_ERROR_CODES = [
  "ASR_AUDIO_UNAVAILABLE",
  "ASR_BUDGET_EXCEEDED",
  "ASR_LIMIT_EXCEEDED",
  "ASR_OUTPUT_INVALID",
  "ASR_TRANSCRIPTION_FAILED",
] as const;

export type WorkerErrorCode = (typeof WORKER_ERROR_CODES)[number];

export interface WorkerEngineSpec {
  readonly engine: WorkerEngine;
  readonly providerIdentity: string;
  readonly scopeFingerprint: string;
  readonly pythonExecutable: string;
  readonly modelPath: string;
  readonly device: "cpu" | "cuda";
  readonly computeType?: "int8" | "float16";
}

export interface WorkerTranscribeJob {
  readonly audioPath: string;
  readonly durationSeconds: number;
  readonly range?: RecognitionRange;
  readonly maxAudioSeconds?: number;
  readonly maxActiveSpeechSeconds?: number;
  readonly biasingPrompt?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: AsrProgressObserver;
}

export interface WorkerExecutionDiagnostics {
  readonly modelReused: boolean;
  readonly loadMs: number;
  readonly inferMs: number;
}

export interface WorkerTranscribeOutput {
  readonly segments: SubtitleBodyItem[];
  readonly language?: string;
  readonly processedSeconds: number;
  readonly activeSpeechSeconds?: number;
  readonly limitations?: readonly AsrLimitation[];
  readonly diagnostics: WorkerExecutionDiagnostics;
}

export interface WorkerReservation {
  readonly modelReused: boolean;
  readonly loadMs: number;
  transcribe(job: WorkerTranscribeJob): Promise<WorkerTranscribeOutput>;
  release(): Promise<void>;
}

export interface EphemeralAsrWorkerOptions {
  idleTtlMs?: number;
  startupTimeoutMs?: number;
  spawnFn?: typeof spawn;
  scriptBuilder?: (spec: WorkerEngineSpec) => string;
  pythonLimitsPrefix?: string;
}

export interface WorkerReadyFrame {
  readonly type: "ready";
  readonly engine: WorkerEngine;
  readonly load_ms: number;
}

export interface WorkerMetaFrame {
  readonly type: "meta";
  readonly id: number;
  readonly language: string | null;
}

export interface WorkerSegmentFrame {
  readonly type: "segment";
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface WorkerDoneFrame {
  readonly type: "done";
  readonly id: number;
  readonly count: number;
  readonly samples: number;
  readonly active_speech_seconds: number | null;
  readonly limitations: readonly AsrLimitation[];
  readonly infer_ms: number;
}

export interface WorkerErrorFrame {
  readonly type: "error";
  readonly id: number;
  readonly code: WorkerErrorCode;
  readonly reason: string;
}

export type WorkerResponseFrame =
  | WorkerMetaFrame
  | WorkerSegmentFrame
  | WorkerDoneFrame
  | WorkerErrorFrame;

export const DEFAULT_WORKER_IDLE_TTL_MS = 120_000;
export const DEFAULT_WORKER_STARTUP_TIMEOUT_MS = 120_000;

const GRACEFUL_SHUTDOWN_ESCALATION_MS = 500;
const KILL_WAIT_FALLBACK_MS = 2_000;
const MAX_STARTUP_STDOUT_BYTES = 64 * 1024;
const MAX_SEGMENT_TEXT_CHARS = 10_000;
const MAX_BIASING_PROMPT_CHARS = 512;
const MAX_TIMING_MS = 86_400_000;

const ALLOWED_ENGINES = new Set<string>(["faster-whisper", "sherpa-onnx"]);
const ALLOWED_LIMITATIONS = new Set<string>(["repetition_loop", "empty_speech"]);
const ALLOWED_ERROR_CODES = new Set<string>(WORKER_ERROR_CODES);
const RECOVERABLE_ERROR_CODES = new Set<WorkerErrorCode>([
  "ASR_AUDIO_UNAVAILABLE",
  "ASR_BUDGET_EXCEEDED",
]);
const ALLOWED_LANGUAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ALLOWED_ERROR_REASON_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

const RUNTIME_ENV_ALLOWLIST = new Set([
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

export const WORKER_PYTHON_LIMITS = [
  "import json, os, sys",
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
  "",
].join("\n");

export function buildWorkerRuntimeEnv(
  source: Record<string, string | undefined>,
): Record<string, string> {
  const sanitized = buildAsrChildEnv(source);
  const env: Record<string, string> = {
    OMP_NUM_THREADS: "4",
    MKL_NUM_THREADS: "4",
    OPENBLAS_NUM_THREADS: "4",
    NUMEXPR_NUM_THREADS: "4",
    TOKENIZERS_PARALLELISM: "false",
  };
  for (const [key, value] of Object.entries(sanitized)) {
    if (value !== undefined && RUNTIME_ENV_ALLOWLIST.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

function defaultScriptBuilder(spec: WorkerEngineSpec): string {
  switch (spec.engine) {
    case "faster-whisper":
      return WHISPER_WORKER_SCRIPT;
    case "sherpa-onnx":
      throw new AsrError(
        "ASR_NOT_READY",
        "The sherpa-onnx worker runtime is not available yet.",
      );
    default: {
      const _exhaustive: never = spec.engine;
      throw new AsrError(
        "ASR_NOT_READY",
        `Unsupported ASR worker engine: ${String(_exhaustive)}`,
      );
    }
  }
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length) return false;
  const wanted = [...expected].sort();
  return actual.every((key, index) => key === wanted[index]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePlainJsonObject(line: string): Record<string, unknown> {
  if (line.length === 0) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker emitted an empty record.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker output was not valid NDJSON.");
  }
  if (!isPlainRecord(parsed)) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker record must be a JSON object.");
  }
  return parsed;
}

function isWorkerEngine(value: unknown): value is WorkerEngine {
  return typeof value === "string" && ALLOWED_ENGINES.has(value);
}

function isAsrLimitation(value: unknown): value is AsrLimitation {
  return typeof value === "string" && ALLOWED_LIMITATIONS.has(value);
}

function isWorkerErrorCode(value: unknown): value is WorkerErrorCode {
  return typeof value === "string" && ALLOWED_ERROR_CODES.has(value);
}

export function parseWorkerReadyFrame(
  line: string,
  expectedEngine?: WorkerEngine,
): WorkerReadyFrame {
  const record = parsePlainJsonObject(line);
  if (
    !hasExactKeys(record, ["type", "engine", "load_ms"]) ||
    record.type !== "ready" ||
    !isWorkerEngine(record.engine) ||
    (expectedEngine !== undefined && record.engine !== expectedEngine) ||
    typeof record.load_ms !== "number" ||
    !Number.isFinite(record.load_ms) ||
    record.load_ms < 0 ||
    record.load_ms > MAX_TIMING_MS
  ) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker ready frame was invalid.");
  }
  return {
    type: "ready",
    engine: record.engine,
    load_ms: record.load_ms,
  };
}

export function parseWorkerResponseFrame(
  line: string,
  expectedId: number,
): WorkerResponseFrame {
  if (!Number.isSafeInteger(expectedId) || expectedId < 1) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker request id was invalid.");
  }
  const record = parsePlainJsonObject(line);
  if (
    typeof record.id !== "number" ||
    !Number.isSafeInteger(record.id) ||
    record.id !== expectedId ||
    typeof record.type !== "string"
  ) {
    throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker response frame header was invalid.");
  }

  switch (record.type) {
    case "meta": {
      if (
        !hasExactKeys(record, ["type", "id", "language"]) ||
        !(
          record.language === null ||
          (typeof record.language === "string" && ALLOWED_LANGUAGE_PATTERN.test(record.language))
        )
      ) {
        throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker metadata frame was invalid.");
      }
      return {
        type: "meta",
        id: record.id,
        language: record.language,
      };
    }
    case "segment": {
      if (
        !hasExactKeys(record, ["type", "id", "start", "end", "text"]) ||
        typeof record.start !== "number" ||
        !Number.isFinite(record.start) ||
        record.start < 0 ||
        typeof record.end !== "number" ||
        !Number.isFinite(record.end) ||
        record.end < record.start ||
        typeof record.text !== "string" ||
        record.text.length === 0 ||
        record.text.length > MAX_SEGMENT_TEXT_CHARS
      ) {
        throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker segment frame was invalid.");
      }
      return {
        type: "segment",
        id: record.id,
        start: record.start,
        end: record.end,
        text: record.text,
      };
    }
    case "done": {
      if (
        !hasExactKeys(record, [
          "type",
          "id",
          "count",
          "samples",
          "active_speech_seconds",
          "limitations",
          "infer_ms",
        ]) ||
        typeof record.count !== "number" ||
        !Number.isInteger(record.count) ||
        record.count < 0 ||
        record.count > MAX_ASR_SEGMENTS ||
        typeof record.samples !== "number" ||
        !Number.isInteger(record.samples) ||
        record.samples < 0 ||
        !(
          record.active_speech_seconds === null ||
          (typeof record.active_speech_seconds === "number" &&
            Number.isFinite(record.active_speech_seconds) &&
            record.active_speech_seconds >= 0 &&
            record.active_speech_seconds <= MAX_ASR_DURATION_SECONDS + 1)
        ) ||
        !Array.isArray(record.limitations) ||
        record.limitations.length > ALLOWED_LIMITATIONS.size ||
        typeof record.infer_ms !== "number" ||
        !Number.isFinite(record.infer_ms) ||
        record.infer_ms < 0 ||
        record.infer_ms > MAX_TIMING_MS
      ) {
        throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker completion frame was invalid.");
      }
      const limitations: AsrLimitation[] = [];
      const seen = new Set<AsrLimitation>();
      for (const item of record.limitations) {
        if (!isAsrLimitation(item) || seen.has(item)) {
          throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker limitations list was invalid.");
        }
        seen.add(item);
        limitations.push(item);
      }
      return {
        type: "done",
        id: record.id,
        count: record.count,
        samples: record.samples,
        active_speech_seconds: record.active_speech_seconds,
        limitations,
        infer_ms: record.infer_ms,
      };
    }
    case "error": {
      if (
        !hasExactKeys(record, ["type", "id", "code", "reason"]) ||
        !isWorkerErrorCode(record.code) ||
        typeof record.reason !== "string" ||
        !ALLOWED_ERROR_REASON_PATTERN.test(record.reason)
      ) {
        throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker error frame was invalid.");
      }
      return {
        type: "error",
        id: record.id,
        code: record.code,
        reason: record.reason,
      };
    }
    default:
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker emitted an unknown frame type.");
  }
}

export function mapWorkerErrorFrame(frame: WorkerErrorFrame): {
  error: AsrError;
  recoverable: boolean;
} {
  const recoverable = RECOVERABLE_ERROR_CODES.has(frame.code);
  switch (frame.code) {
    case "ASR_AUDIO_UNAVAILABLE":
      return {
        recoverable,
        error: new AsrError(
          "ASR_AUDIO_UNAVAILABLE",
          frame.reason === "audio_open_failed" || frame.reason === "audio_decode_failed"
            ? "Audio could not be decoded for transcription."
            : "Cannot map audio timestamps to the requested interval.",
        ),
      };
    case "ASR_BUDGET_EXCEEDED":
      return {
        recoverable,
        error: new AsrError(
          "ASR_BUDGET_EXCEEDED",
          frame.reason === "active_speech_budget_exceeded"
            ? "Active speech exceeds the automatic recognition budget."
            : "Decoded audio exceeds the automatic recognition budget.",
        ),
      };
    case "ASR_LIMIT_EXCEEDED":
      return {
        recoverable,
        error: new AsrError(
          "ASR_LIMIT_EXCEEDED",
          "Decoded audio exceeds the maximum ASR duration limit.",
        ),
      };
    case "ASR_OUTPUT_INVALID":
      return {
        recoverable,
        error: new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output was invalid."),
      };
    case "ASR_TRANSCRIPTION_FAILED":
      return {
        recoverable,
        error: new AsrError("ASR_TRANSCRIPTION_FAILED", "Managed ASR transcription failed.", true),
      };
    default: {
      const _exhaustive: never = frame.code;
      return {
        recoverable: false,
        error: new AsrError(
          "ASR_OUTPUT_INVALID",
          `Unexpected worker error code: ${String(_exhaustive)}`,
        ),
      };
    }
  }
}

function validateSpec(spec: WorkerEngineSpec): void {
  if (!isWorkerEngine(spec.engine)) {
    throw new AsrError("ASR_NOT_READY", "The ASR worker engine is not allowlisted.");
  }
  if (spec.device !== "cpu" && spec.device !== "cuda") {
    throw new AsrError("ASR_NOT_READY", "The ASR worker device is not allowlisted.");
  }
  if (
    spec.computeType !== undefined &&
    spec.computeType !== "int8" &&
    spec.computeType !== "float16"
  ) {
    throw new AsrError("ASR_NOT_READY", "The ASR worker compute type is not allowlisted.");
  }
  if (
    !spec.providerIdentity ||
    !spec.scopeFingerprint ||
    !spec.pythonExecutable ||
    !spec.modelPath ||
    spec.modelPath.includes("\0") ||
    spec.pythonExecutable.includes("\0")
  ) {
    throw new AsrError("ASR_NOT_READY", "The ASR worker specification is incomplete.");
  }
}

function specsMatch(a: WorkerEngineSpec, b: WorkerEngineSpec): boolean {
  return (
    a.providerIdentity === b.providerIdentity &&
    a.scopeFingerprint === b.scopeFingerprint &&
    a.engine === b.engine &&
    a.pythonExecutable === b.pythonExecutable &&
    a.modelPath === b.modelPath &&
    a.device === b.device &&
    a.computeType === b.computeType
  );
}

interface Refable {
  ref?: () => unknown;
  unref?: () => unknown;
}

function isRefable(value: unknown): value is Refable {
  return typeof value === "object" && value !== null;
}

function refChild(child: ChildProcess): void {
  child.ref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (isRefable(stream) && typeof stream.ref === "function") {
      stream.ref();
    }
  }
}

function unrefChild(child: ChildProcess): void {
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (isRefable(stream) && typeof stream.unref === "function") {
      stream.unref();
    }
  }
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function destroyChildStdin(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {
    return;
  }
}

function killProcessTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = execFile(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        {
          env: buildAsrChildEnv(process.env),
          windowsHide: true,
        },
        () => {},
      );
      killer.unref();
    } catch {
      // Fallback to direct process termination below.
    }
    try {
      child.kill("SIGKILL");
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ESRCH" && code !== "EPERM") {
        throw error;
      }
    }
    destroyChildStdin(child);
    return;
  }
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      destroyChildStdin(child);
      return;
    } catch {
      // POSIX process group may already have exited; fall back to direct child kill.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ESRCH" && code !== "EPERM") {
      throw error;
    }
  }
  destroyChildStdin(child);
}

function waitWithFallback(promise: Promise<void>, fallbackMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, fallbackMs);
    timer.unref();
    void promise.then(finish, finish);
  });
}

function encodeAsciiJson(payload: Record<string, unknown>): string {
  return JSON.stringify(payload).replace(/[^\x00-\x7f]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function writeNdjsonLine(child: ChildProcess, payload: Record<string, unknown>): void {
  const stdin = child.stdin;
  if (!stdin || !stdin.writable || stdin.destroyed) {
    throw new AsrError(
      "ASR_TRANSCRIPTION_FAILED",
      "Managed ASR worker input stream is closed.",
      true,
    );
  }
  stdin.write(`${encodeAsciiJson(payload)}\n`);
}

interface LiveWorkerProcess {
  readonly spec: WorkerEngineSpec;
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly exitPromise: Promise<void>;
  exited: boolean;
  nextRequestId: number;
  pendingBytes: number;
  lineBuffer: string;
  lineDecoder: StringDecoder;
  onLine: ((line: string) => void) | null;
  onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | null;
  onSpawnError: ((error: Error) => void) | null;
}

type InternalState =
  | { kind: "stopped" }
  | {
      kind: "starting";
      proc: LiveWorkerProcess | null;
      abort: (error: Error) => Promise<void>;
    }
  | {
      kind: "idle";
      proc: LiveWorkerProcess;
      idleTimer: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "reserved";
      proc: LiveWorkerProcess;
      reservationId: number;
      coldSpawned: boolean;
      loadMs: number;
      transcribeCalled: boolean;
    }
  | {
      kind: "busy";
      proc: LiveWorkerProcess;
      reservationId: number;
      coldSpawned: boolean;
      loadMs: number;
      requestId: number;
      abort: (error: Error) => Promise<void>;
    };

export class EphemeralAsrWorker {
  private readonly idleTtlMs: number;
  private readonly startupTimeoutMs: number;
  private readonly spawnFn: typeof spawn;
  private readonly scriptBuilder: (spec: WorkerEngineSpec) => string;
  private readonly pythonLimitsPrefix: string;
  private state: InternalState = { kind: "stopped" };
  private nextReservationId = 0;
  private readonly closingProcs = new Set<LiveWorkerProcess>();
  private readonly escalationTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: EphemeralAsrWorkerOptions = {}) {
    const idleTtlMs = options.idleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS;
    const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_WORKER_STARTUP_TIMEOUT_MS;
    if (!Number.isFinite(idleTtlMs) || idleTtlMs < 0) {
      throw new ValidationError("Worker idleTtlMs must be a non-negative finite number.");
    }
    if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) {
      throw new ValidationError("Worker startupTimeoutMs must be a positive finite number.");
    }
    this.idleTtlMs = idleTtlMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.spawnFn = options.spawnFn ?? spawn;
    this.scriptBuilder = options.scriptBuilder ?? defaultScriptBuilder;
    this.pythonLimitsPrefix = options.pythonLimitsPrefix ?? WORKER_PYTHON_LIMITS;
  }

  getState(): WorkerState {
    return this.state.kind;
  }

  getActivePid(): number | undefined {
    switch (this.state.kind) {
      case "stopped":
        return undefined;
      case "starting":
        return this.state.proc && !this.state.proc.exited ? this.state.proc.pid : undefined;
      case "idle":
      case "reserved":
      case "busy":
        return this.state.proc.exited ? undefined : this.state.proc.pid;
      default: {
        const _exhaustive: never = this.state;
        return _exhaustive;
      }
    }
  }

  async reserve(
    spec: WorkerEngineSpec,
    callerSignal?: AbortSignal,
  ): Promise<WorkerReservation> {
    const signal = getOperationSignal(callerSignal);
    throwIfAborted(signal);
    validateSpec(spec);

    if (
      this.state.kind === "starting" ||
      this.state.kind === "reserved" ||
      this.state.kind === "busy"
    ) {
      throw new AsrError(
        "ASR_BUSY",
        "Another ASR worker operation is already active. Retry after it finishes.",
        true,
      );
    }

    let priorProc: LiveWorkerProcess | null = null;
    if (this.state.kind === "idle") {
      const { proc, idleTimer } = this.state;
      clearTimeout(idleTimer);
      if (this.isProcHealthy(proc) && specsMatch(proc.spec, spec)) {
        try {
          writeNdjsonLine(proc.child, { type: "reserve" });
          refChild(proc.child);
          const reservationId = ++this.nextReservationId;
          this.state = {
            kind: "reserved",
            proc,
            reservationId,
            coldSpawned: false,
            loadMs: 0,
            transcribeCalled: false,
          };
          return this.createReservation(reservationId, true, 0);
        } catch {
          priorProc = proc;
        }
      } else {
        priorProc = proc;
      }
    }

    return await this.coldStartAndReserve(spec, priorProc, signal);
  }

  async invalidate(reason: string): Promise<void> {
    switch (this.state.kind) {
      case "stopped":
        return;
      case "idle": {
        const { proc, idleTimer } = this.state;
        clearTimeout(idleTimer);
        this.state = { kind: "stopped" };
        logger.debug("Invalidating idle ASR worker.", { reason }, { type: "asr-worker" });
        await this.killAndWait(proc);
        return;
      }
      case "reserved": {
        const { proc } = this.state;
        this.state = { kind: "stopped" };
        logger.debug("Invalidating reserved ASR worker.", { reason }, { type: "asr-worker" });
        await this.killAndWait(proc);
        return;
      }
      case "starting": {
        const { abort } = this.state;
        logger.debug("Invalidating starting ASR worker.", { reason }, { type: "asr-worker" });
        await abort(new AsrError("ASR_NOT_READY", "Managed ASR worker was invalidated.", true));
        return;
      }
      case "busy": {
        const { abort } = this.state;
        logger.debug("Invalidating active ASR worker.", { reason }, { type: "asr-worker" });
        await abort(new AsrError("ASR_NOT_READY", "Managed ASR worker was invalidated.", true));
        return;
      }
      default: {
        const _exhaustive: never = this.state;
        return _exhaustive;
      }
    }
  }

  async invalidateForScope(scopeFingerprint: string): Promise<void> {
    const activeProc = this.getActiveProcess();
    if (!activeProc) return;
    const scopeMatched = activeProc.spec.scopeFingerprint === scopeFingerprint;
    logger.debug(
      "Invalidating ASR worker for credential scope change.",
      { scope_matched: scopeMatched },
      { type: "asr-worker" },
    );
    await this.invalidate("credential_reload");
  }

  async dispose(): Promise<void> {
    for (const timer of this.escalationTimers) {
      clearTimeout(timer);
    }
    this.escalationTimers.clear();
    await this.invalidate("shutdown");
    const pending = [...this.closingProcs];
    await Promise.all(pending.map((proc) => this.killAndWait(proc)));
  }

  disposeSync(): void {
    for (const timer of this.escalationTimers) {
      clearTimeout(timer);
    }
    this.escalationTimers.clear();

    const current = this.state;
    this.state = { kind: "stopped" };
    switch (current.kind) {
      case "stopped":
        break;
      case "idle":
        clearTimeout(current.idleTimer);
        killProcessTree(current.proc.child);
        break;
      case "reserved":
        killProcessTree(current.proc.child);
        break;
      case "starting":
        if (current.proc) killProcessTree(current.proc.child);
        break;
      case "busy":
        killProcessTree(current.proc.child);
        break;
      default: {
        const _exhaustive: never = current;
        void _exhaustive;
      }
    }
    for (const proc of this.closingProcs) {
      killProcessTree(proc.child);
    }
    this.closingProcs.clear();
  }

  private readState(): InternalState {
    return this.state;
  }

  private getActiveProcess(): LiveWorkerProcess | null {
    switch (this.state.kind) {
      case "stopped":
        return null;
      case "starting":
        return this.state.proc;
      case "idle":
      case "reserved":
      case "busy":
        return this.state.proc;
      default: {
        const _exhaustive: never = this.state;
        return _exhaustive;
      }
    }
  }

  private isProcHealthy(proc: LiveWorkerProcess): boolean {
    return (
      !proc.exited &&
      proc.child.exitCode === null &&
      !proc.child.killed &&
      proc.lineBuffer.length === 0 &&
      Boolean(proc.child.stdin?.writable && !proc.child.stdin.destroyed)
    );
  }

  private createReservation(
    reservationId: number,
    modelReused: boolean,
    loadMs: number,
  ): WorkerReservation {
    let released = false;
    let firstTranscribe = true;

    return {
      modelReused,
      loadMs,
      transcribe: async (job: WorkerTranscribeJob): Promise<WorkerTranscribeOutput> => {
        if (released) {
          throw new AsrError(
            "ASR_NOT_READY",
            "Managed ASR worker reservation has already been released.",
            true,
          );
        }
        if (this.state.kind === "busy" && this.state.reservationId === reservationId) {
          throw new AsrError(
            "ASR_BUSY",
            "Another ASR transcription is already running on this worker.",
            true,
          );
        }
        if (this.state.kind !== "reserved" || this.state.reservationId !== reservationId) {
          throw new AsrError(
            "ASR_NOT_READY",
            "Managed ASR worker reservation is no longer active.",
            true,
          );
        }
        const effectiveModelReused = firstTranscribe ? modelReused : true;
        const effectiveLoadMs = firstTranscribe ? loadMs : 0;
        firstTranscribe = false;
        return await this.runTranscribe(
          reservationId,
          job,
          effectiveModelReused,
          effectiveLoadMs,
        );
      },
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        await this.releaseReservation(reservationId);
      },
    };
  }

  private async coldStartAndReserve(
    spec: WorkerEngineSpec,
    priorProc: LiveWorkerProcess | null,
    signal?: AbortSignal,
  ): Promise<WorkerReservation> {
    let settled = false;
    let currentProc: LiveWorkerProcess | null = null;
    let resolveReady!: (result: { ready: WorkerReadyFrame; reservationId: number }) => void;
    let rejectReady!: (error: Error) => void;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let abortPromise: Promise<void> | null = null;

    const readyPromise = new Promise<{ ready: WorkerReadyFrame; reservationId: number }>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    readyPromise.catch(() => {});

    const cleanupListeners = () => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      signal?.removeEventListener("abort", onSignalAbort);
    };

    const failStartup = (error: Error, killProc: boolean): Promise<void> => {
      if (abortPromise) return abortPromise;
      abortPromise = (async () => {
        cleanupListeners();
        const procToKill = currentProc;
        if (this.state.kind === "starting") {
          this.state = { kind: "stopped" };
        }
        if (procToKill) {
          procToKill.onLine = null;
          procToKill.onExit = null;
          procToKill.onSpawnError = null;
          if (killProc) {
            await this.killAndWait(procToKill);
          }
        }
        if (!settled) {
          settled = true;
          rejectReady(error);
        }
      })();
      return abortPromise;
    };

    const onSignalAbort = () => {
      void failStartup(createAbortError(), true);
    };

    this.state = {
      kind: "starting",
      proc: null,
      abort: (error: Error) => failStartup(error, true),
    };

    signal?.addEventListener("abort", onSignalAbort, { once: true });

    const procsToDrain = new Set<LiveWorkerProcess>(this.closingProcs);
    if (priorProc) {
      procsToDrain.add(priorProc);
    }
    if (procsToDrain.size > 0) {
      await Promise.all([...procsToDrain].map((proc) => this.killAndWait(proc)));
      if (settled || signal?.aborted || this.state.kind !== "starting") {
        const err = signal?.aborted
          ? createAbortError()
          : new AsrError("ASR_NOT_READY", "Managed ASR worker startup was cancelled.", true);
        await failStartup(err, false);
        return await readyPromise.then(() => {
          throw err;
        });
      }
    }

    let script: string;
    try {
      script = this.pythonLimitsPrefix + this.scriptBuilder(spec);
    } catch (error) {
      const normalized =
        error instanceof Error
          ? error
          : new AsrError("ASR_NOT_READY", "Unable to build ASR worker script.");
      await failStartup(normalized, false);
      return await readyPromise.then(() => {
        throw normalized;
      });
    }

    if (signal?.aborted || this.state.kind !== "starting") {
      const err = signal?.aborted
        ? createAbortError()
        : new AsrError("ASR_NOT_READY", "Managed ASR worker startup was cancelled.", true);
      await failStartup(err, false);
      return await readyPromise.then(() => {
        throw err;
      });
    }

    let proc: LiveWorkerProcess;
    try {
      proc = this.spawnWorkerProcess(spec, script);
    } catch {
      const err = new AsrError(
        "ASR_TRANSCRIPTION_FAILED",
        "Managed ASR worker could not start.",
        true,
      );
      await failStartup(err, false);
      return await readyPromise.then(() => {
        throw err;
      });
    }
    currentProc = proc;
    if (this.state.kind === "starting") {
      this.state.proc = proc;
    }

    startupTimer = setTimeout(() => {
      void failStartup(
        new AsrError(
          "ASR_TRANSCRIPTION_TIMEOUT",
          "Managed ASR worker startup timed out.",
          true,
        ),
        true,
      );
    }, this.startupTimeoutMs);

    proc.onSpawnError = () => {
      void failStartup(
        new AsrError("ASR_TRANSCRIPTION_FAILED", "Managed ASR worker could not start.", true),
        false,
      );
    };

    proc.onExit = () => {
      if (settled) return;
      void failStartup(
        new AsrError(
          "ASR_TRANSCRIPTION_FAILED",
          "Managed ASR worker exited before becoming ready.",
          true,
        ),
        false,
      );
    };

    proc.onLine = (line: string) => {
      if (settled) return;
      let frame: WorkerReadyFrame;
      try {
        frame = parseWorkerReadyFrame(line, spec.engine);
      } catch (error) {
        const asrError =
          error instanceof AsrError
            ? error
            : new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker ready frame was invalid.");
        void failStartup(asrError, true);
        return;
      }
      if (this.state.kind !== "starting" || this.state.proc !== proc) {
        void failStartup(
          new AsrError("ASR_NOT_READY", "Managed ASR worker was invalidated.", true),
          true,
        );
        return;
      }
      cleanupListeners();
      settled = true;
      proc.pendingBytes = 0;
      proc.onLine = () => {
        this.handleUnexpectedOutput(proc);
      };
      proc.onExit = () => {
        this.handleUnexpectedExit(proc);
      };
      proc.onSpawnError = null;
      const reservationId = ++this.nextReservationId;
      this.state = {
        kind: "reserved",
        proc,
        reservationId,
        coldSpawned: true,
        loadMs: frame.load_ms,
        transcribeCalled: false,
      };
      resolveReady({ ready: frame, reservationId });
    };

    try {
      const computeType =
        spec.computeType ??
        (spec.engine === "faster-whisper"
          ? spec.device === "cuda"
            ? "float16"
            : "int8"
          : null);
      writeNdjsonLine(proc.child, {
        type: "init",
        engine: spec.engine,
        model_path: spec.modelPath,
        device: spec.device,
        compute_type: computeType,
        idle_ttl_ms: this.idleTtlMs,
      });
    } catch (error) {
      const asrError =
        error instanceof AsrError
          ? error
          : new AsrError("ASR_TRANSCRIPTION_FAILED", "Failed to initialize ASR worker.", true);
      await failStartup(asrError, true);
    }

    const { ready, reservationId } = await readyPromise;
    const postReady = this.readState();

    if (
      postReady.kind !== "reserved" ||
      postReady.reservationId !== reservationId ||
      postReady.proc !== proc ||
      !this.isProcHealthy(proc)
    ) {
      if (postReady.kind === "reserved" && postReady.reservationId === reservationId) {
        this.state = { kind: "stopped" };
      }
      await this.killAndWait(proc);
      throw new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker emitted trailing startup data.");
    }

    return this.createReservation(reservationId, false, ready.load_ms);
  }

  private spawnWorkerProcess(spec: WorkerEngineSpec, script: string): LiveWorkerProcess {
    const env = buildWorkerRuntimeEnv(process.env);
    const child = this.spawnFn(spec.pythonExecutable, ["-I", "-X", "utf8", "-c", script], {
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const proc: LiveWorkerProcess = {
      spec,
      child,
      pid: child.pid,
      exitPromise,
      exited: false,
      nextRequestId: 1,
      pendingBytes: 0,
      lineBuffer: "",
      lineDecoder: new StringDecoder("utf8"),
      onLine: null,
      onExit: null,
      onSpawnError: null,
    };

    const markExited = (code: number | null, signal: NodeJS.Signals | null) => {
      if (proc.exited) return;
      proc.exited = true;
      resolveExit();
      proc.onExit?.(code, signal);
    };

    child.stdin?.on("error", () => {});
    child.stderr?.resume();

    child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(proc, chunk);
    });

    child.once("error", (error) => {
      if (!proc.exited) {
        proc.exited = true;
        resolveExit();
        proc.onSpawnError?.(error);
      }
    });

    let exitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    child.once("exit", (code, signal) => {
      exitFallbackTimer = setTimeout(() => markExited(code, signal), 200);
      exitFallbackTimer.unref();
    });

    child.once("close", (code, signal) => {
      if (exitFallbackTimer !== undefined) {
        clearTimeout(exitFallbackTimer);
        exitFallbackTimer = undefined;
      }
      markExited(code, signal);
    });

    return proc;
  }

  private handleStdoutChunk(proc: LiveWorkerProcess, chunk: Buffer): void {
    if (proc.exited) return;

    if (this.state.kind === "starting" && this.state.proc === proc) {
      proc.pendingBytes += chunk.byteLength;
      if (proc.pendingBytes > MAX_STARTUP_STDOUT_BYTES) {
        void this.state.abort(
          new AsrError(
            "ASR_OUTPUT_INVALID",
            "Managed ASR worker startup output exceeded its limit.",
          ),
        );
        return;
      }
    } else if (this.state.kind === "busy" && this.state.proc === proc) {
      proc.pendingBytes += chunk.byteLength;
      if (proc.pendingBytes > MAX_ASR_STDOUT_BYTES) {
        void this.state.abort(
          new AsrError("ASR_OUTPUT_INVALID", "Managed ASR output exceeded its limit."),
        );
        return;
      }
    } else {
      this.handleUnexpectedOutput(proc);
      return;
    }

    const decoded = proc.lineBuffer + proc.lineDecoder.write(chunk);
    const parts = decoded.split("\n");
    proc.lineBuffer = parts.pop() ?? "";

    for (const rawLine of parts) {
      if (proc.exited) return;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      proc.onLine?.(line);
    }

    const afterLines = this.readState();
    const hasTrailingBytes = chunk.lastIndexOf(0x0a) !== chunk.byteLength - 1;
    if (
      !proc.exited &&
      (proc.lineBuffer.length > 0 || hasTrailingBytes) &&
      (afterLines.kind === "reserved" || afterLines.kind === "idle") &&
      afterLines.proc === proc
    ) {
      this.handleUnexpectedOutput(proc);
    }
  }

  private handleUnexpectedOutput(proc: LiveWorkerProcess): void {
    if (this.state.kind === "idle" && this.state.proc === proc) {
      clearTimeout(this.state.idleTimer);
      this.state = { kind: "stopped" };
      void this.killAndWait(proc);
      return;
    }
    if (this.state.kind === "reserved" && this.state.proc === proc) {
      this.state = { kind: "stopped" };
      void this.killAndWait(proc);
      return;
    }
    void this.killAndWait(proc);
  }

  private handleUnexpectedExit(proc: LiveWorkerProcess): void {
    if (this.state.kind === "idle" && this.state.proc === proc) {
      clearTimeout(this.state.idleTimer);
      this.state = { kind: "stopped" };
      return;
    }
    if (this.state.kind === "reserved" && this.state.proc === proc) {
      this.state = { kind: "stopped" };
    }
  }

  private validateJob(job: WorkerTranscribeJob) {
    if (!job.audioPath || job.audioPath.includes("\0")) {
      throw new AsrError("ASR_AUDIO_UNAVAILABLE", "The audio path for transcription is invalid.");
    }
    if (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0) {
      throw new ValidationError("Worker transcription timeoutMs must be a positive finite number.");
    }
    if (!Number.isFinite(job.durationSeconds) || job.durationSeconds <= 0) {
      throw new AsrError("ASR_AUDIO_UNAVAILABLE", "The selected Part has invalid duration metadata.");
    }
    if (job.durationSeconds > MAX_ASR_DURATION_SECONDS) {
      throw new AsrError(
        "ASR_LIMIT_EXCEEDED",
        `The selected Part exceeds the ${MAX_ASR_DURATION_SECONDS}-second ASR limit.`,
      );
    }
    if (
      job.maxAudioSeconds !== undefined &&
      (!Number.isFinite(job.maxAudioSeconds) || job.maxAudioSeconds < 0)
    ) {
      throw new ValidationError("Worker maxAudioSeconds must be a non-negative finite number.");
    }
    if (
      job.maxActiveSpeechSeconds !== undefined &&
      (!Number.isFinite(job.maxActiveSpeechSeconds) || job.maxActiveSpeechSeconds < 0)
    ) {
      throw new ValidationError(
        "Worker maxActiveSpeechSeconds must be a non-negative finite number.",
      );
    }
    if (
      job.biasingPrompt !== undefined &&
      (job.biasingPrompt.includes("\0") || job.biasingPrompt.length > MAX_BIASING_PROMPT_CHARS)
    ) {
      throw new ValidationError("Worker biasingPrompt is invalid.");
    }
    return recognitionWindow(job.range, job.durationSeconds);
  }

  private async runTranscribe(
    reservationId: number,
    job: WorkerTranscribeJob,
    modelReused: boolean,
    loadMs: number,
  ): Promise<WorkerTranscribeOutput> {
    const signal = getOperationSignal(job.signal);
    throwIfAborted(signal);

    if (this.state.kind !== "reserved" || this.state.reservationId !== reservationId) {
      throw new AsrError(
        "ASR_NOT_READY",
        "Managed ASR worker reservation is no longer active.",
        true,
      );
    }

    const window = this.validateJob(job);
    const { proc, coldSpawned } = this.state;

    if (!this.isProcHealthy(proc)) {
      this.state = { kind: "stopped" };
      await this.killAndWait(proc);
      throw new AsrError(
        "ASR_TRANSCRIPTION_FAILED",
        "Managed ASR worker is no longer healthy.",
        true,
      );
    }

    const requestId = proc.nextRequestId;
    proc.nextRequestId += 1;
    proc.pendingBytes = 0;

    let settled = false;
    let sawMeta = false;
    let language: string | undefined;
    const segments: SubtitleBodyItem[] = [];
    let previousStart = -1;
    let totalChars = 0;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let abortPromise: Promise<void> | null = null;

    let resolveJob!: (output: WorkerTranscribeOutput) => void;
    let rejectJob!: (error: Error) => void;
    const jobPromise = new Promise<WorkerTranscribeOutput>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    jobPromise.catch(() => {});

    const cleanup = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      signal?.removeEventListener("abort", onSignalAbort);
    };

    const restoreReserved = () => {
      proc.pendingBytes = 0;
      proc.onLine = () => {
        this.handleUnexpectedOutput(proc);
      };
      proc.onExit = () => {
        this.handleUnexpectedExit(proc);
      };
      if (this.state.kind === "busy" && this.state.reservationId === reservationId) {
        this.state = {
          kind: "reserved",
          proc,
          reservationId,
          coldSpawned,
          loadMs,
          transcribeCalled: true,
        };
      }
    };

    const failFatal = (error: Error, killProc: boolean): Promise<void> => {
      if (abortPromise) return abortPromise;
      abortPromise = (async () => {
        cleanup();
        proc.onLine = null;
        proc.onExit = null;
        if (this.state.kind === "busy" && this.state.proc === proc) {
          this.state = { kind: "stopped" };
        }
        if (killProc) {
          await this.killAndWait(proc);
        }
        if (!settled) {
          settled = true;
          rejectJob(error);
        }
      })();
      return abortPromise;
    };

    const failRecoverable = (error: AsrError) => {
      if (settled) return;
      cleanup();
      restoreReserved();
      settled = true;
      rejectJob(error);
    };

    const onSignalAbort = () => {
      void failFatal(createAbortError(), true);
    };

    this.state = {
      kind: "busy",
      proc,
      reservationId,
      coldSpawned,
      loadMs,
      requestId,
      abort: (error: Error) => failFatal(error, true),
    };

    signal?.addEventListener("abort", onSignalAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      void failFatal(
        new AsrError("ASR_TRANSCRIPTION_TIMEOUT", "Managed ASR exceeded the time limit.", true),
        true,
      );
    }, job.timeoutMs);

    proc.onExit = () => {
      if (settled) return;
      void failFatal(
        new AsrError(
          "ASR_TRANSCRIPTION_FAILED",
          "Managed ASR worker exited unexpectedly.",
          true,
        ),
        false,
      );
    };

    proc.onLine = (line: string) => {
      if (settled) return;
      let frame: WorkerResponseFrame;
      try {
        frame = parseWorkerResponseFrame(line, requestId);
      } catch (error) {
        const asrError =
          error instanceof AsrError
            ? error
            : new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker output was invalid.");
        void failFatal(asrError, true);
        return;
      }

      switch (frame.type) {
        case "meta": {
          if (sawMeta) {
            void failFatal(
              new AsrError("ASR_OUTPUT_INVALID", "Managed ASR worker emitted duplicate metadata."),
              true,
            );
            return;
          }
          sawMeta = true;
          language = frame.language ?? undefined;
          job.onProgress?.({
            stage: "transcribing",
            segmentCount: 0,
            endSeconds: 0,
            durationSeconds: window.seconds,
          });
          return;
        }
        case "segment": {
          if (
            !sawMeta ||
            frame.start < window.offsetSeconds ||
            frame.start < previousStart ||
            segments.length >= MAX_ASR_SEGMENTS
          ) {
            void failFatal(
              new AsrError("ASR_OUTPUT_INVALID", "Managed ASR segment data was invalid."),
              true,
            );
            return;
          }
          totalChars += frame.text.length;
          if (totalChars > MAX_ASR_TRANSCRIPT_CHARS) {
            void failFatal(
              new AsrError("ASR_OUTPUT_INVALID", "Managed ASR transcript exceeded its text limit."),
              true,
            );
            return;
          }
          previousStart = frame.start;
          const sanitized: SubtitleBodyItem = {
            from: frame.start,
            to: frame.end,
            content: sanitizeRemoteText(frame.text),
          };
          segments.push(sanitized);
          job.onProgress?.({
            stage: "transcribing",
            segmentCount: segments.length,
            endSeconds: Math.max(0, sanitized.to - window.offsetSeconds),
            durationSeconds: window.seconds,
          });
          return;
        }
        case "done": {
          if (
            !sawMeta ||
            frame.count !== segments.length ||
            frame.samples > window.limit - window.first
          ) {
            void failFatal(
              new AsrError("ASR_OUTPUT_INVALID", "Managed ASR completion frame was invalid."),
              true,
            );
            return;
          }
          const decodedEnd = (window.first + frame.samples) / WHISPER_SAMPLE_RATE;
          for (const segment of segments) {
            if (segment.to > decodedEnd) {
              void failFatal(
                new AsrError("ASR_OUTPUT_INVALID", "Managed ASR segment escaped decoded audio."),
                true,
              );
              return;
            }
          }
          if (frame.samples === 0 || window.first + frame.samples < window.required) {
            failRecoverable(
              new AsrError(
                "ASR_AUDIO_UNAVAILABLE",
                "Decoded audio ended before the requested interval.",
              ),
            );
            return;
          }
          cleanup();
          restoreReserved();
          settled = true;
          logger.info(
            "Managed ASR worker completed transcription.",
            {
              engine: proc.spec.engine,
              device: proc.spec.device,
              model_reused: modelReused,
              load_ms: loadMs,
              infer_ms: frame.infer_ms,
            },
            { type: "asr-worker" },
          );
          const activeSpeechSeconds =
            frame.active_speech_seconds !== null ? frame.active_speech_seconds : undefined;
          const limitations = collectAsrLimitations(segments, frame.limitations, {
            activeSpeechSeconds,
          });
          resolveJob({
            segments,
            ...(language !== undefined && { language }),
            processedSeconds: frame.samples / WHISPER_SAMPLE_RATE,
            ...(activeSpeechSeconds !== undefined && {
              activeSpeechSeconds,
            }),
            ...(limitations.length > 0 && { limitations }),
            diagnostics: {
              modelReused,
              loadMs,
              inferMs: frame.infer_ms,
            },
          });
          return;
        }
        case "error": {
          const mapped = mapWorkerErrorFrame(frame);
          if (mapped.recoverable) {
            failRecoverable(mapped.error);
          } else {
            void failFatal(mapped.error, true);
          }
          return;
        }
        default: {
          const _exhaustive: never = frame;
          void _exhaustive;
        }
      }
    };

    const maxAudioSamples =
      job.maxAudioSeconds !== undefined
        ? Math.floor(Math.min(MAX_ASR_DURATION_SECONDS, job.maxAudioSeconds) * WHISPER_SAMPLE_RATE)
        : null;
    const maxActiveSpeechSamples =
      job.maxActiveSpeechSeconds !== undefined
        ? Math.floor(
            Math.min(MAX_ASR_DURATION_SECONDS, job.maxActiveSpeechSeconds) * WHISPER_SAMPLE_RATE,
          )
        : null;
    const biasingPrompt =
      job.biasingPrompt !== undefined && job.biasingPrompt.length > 0 ? job.biasingPrompt : null;

    try {
      writeNdjsonLine(proc.child, {
        type: "transcribe",
        id: requestId,
        audio_path: job.audioPath,
        first_sample: window.first,
        limit_sample: job.range ? window.limit : null,
        max_audio_samples: maxAudioSamples,
        max_active_speech_samples: maxActiveSpeechSamples,
        biasing_prompt: biasingPrompt,
      });
    } catch (error) {
      const asrError =
        error instanceof AsrError
          ? error
          : new AsrError("ASR_TRANSCRIPTION_FAILED", "Failed to dispatch ASR job to worker.", true);
      await failFatal(asrError, true);
    }

    return await jobPromise;
  }

  private async releaseReservation(reservationId: number): Promise<void> {
    if (this.state.kind === "busy" && this.state.reservationId === reservationId) {
      await this.state.abort(
        new AsrError("ASR_NOT_READY", "Managed ASR worker reservation was released early.", true),
      );
      return;
    }

    if (this.state.kind !== "reserved" || this.state.reservationId !== reservationId) {
      return;
    }

    const { proc, coldSpawned, transcribeCalled } = this.state;
    if ((coldSpawned && !transcribeCalled) || !this.isProcHealthy(proc)) {
      this.state = { kind: "stopped" };
      await this.killAndWait(proc);
      return;
    }

    try {
      writeNdjsonLine(proc.child, { type: "release" });
    } catch {
      this.state = { kind: "stopped" };
      await this.killAndWait(proc);
      return;
    }

    unrefChild(proc.child);
    const idleTimer = setTimeout(() => {
      void this.handleIdleExpiry(proc);
    }, this.idleTtlMs);
    idleTimer.unref();

    this.state = {
      kind: "idle",
      proc,
      idleTimer,
    };
  }

  private async handleIdleExpiry(proc: LiveWorkerProcess): Promise<void> {
    if (this.state.kind !== "idle" || this.state.proc !== proc) {
      return;
    }
    clearTimeout(this.state.idleTimer);
    this.state = { kind: "stopped" };
    await this.gracefulShutdown(proc);
  }

  private async gracefulShutdown(proc: LiveWorkerProcess): Promise<void> {
    if (proc.exited) return;
    this.closingProcs.add(proc);
    void proc.exitPromise.then(() => {
      this.closingProcs.delete(proc);
    });
    proc.onLine = null;
    proc.onExit = null;

    try {
      if (proc.child.stdin?.writable && !proc.child.stdin.destroyed) {
        proc.child.stdin.write('{"type":"shutdown"}\n');
        proc.child.stdin.end();
      } else {
        killProcessTree(proc.child);
      }
    } catch {
      killProcessTree(proc.child);
    }

    const escalationTimer = setTimeout(() => {
      this.escalationTimers.delete(escalationTimer);
      if (!proc.exited) {
        killProcessTree(proc.child);
      }
    }, GRACEFUL_SHUTDOWN_ESCALATION_MS);
    escalationTimer.unref();
    this.escalationTimers.add(escalationTimer);

    try {
      await waitWithFallback(proc.exitPromise, GRACEFUL_SHUTDOWN_ESCALATION_MS + KILL_WAIT_FALLBACK_MS);
    } finally {
      clearTimeout(escalationTimer);
      this.escalationTimers.delete(escalationTimer);
      if (proc.exited) {
        this.closingProcs.delete(proc);
      }
    }
  }

  private async killAndWait(proc: LiveWorkerProcess): Promise<void> {
    if (proc.exited) {
      this.closingProcs.delete(proc);
      return;
    }
    this.closingProcs.add(proc);
    void proc.exitPromise.then(() => {
      this.closingProcs.delete(proc);
    });
    proc.onLine = null;
    proc.onExit = null;
    killProcessTree(proc.child);
    try {
      await waitWithFallback(proc.exitPromise, KILL_WAIT_FALLBACK_MS);
    } finally {
      if (proc.exited) {
        this.closingProcs.delete(proc);
      }
    }
  }
}
