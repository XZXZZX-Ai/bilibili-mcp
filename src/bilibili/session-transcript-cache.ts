import type { AsrProgressEvent, AsrProgressObserver } from "../asr/progress.js";
import type { RecognitionRange } from "../asr/whisper.js";
import {
  createAbortError,
  runWithOperationSignal,
  throwIfAborted,
} from "../security/operation-context.js";
import { credentialManager, type CredentialScope } from "../utils/credentials.js";
import type { resolvePartCid } from "./navigation.js";
import type { ChapterInfo, SubtitleBodyItem, SubtitleVerification, VideoTranscriptData } from "./types.js";

export type ResolvedPart = Awaited<ReturnType<typeof resolvePartCid>>;
export type TranscriptTrack = {
  segments: SubtitleBodyItem[];
  language?: string;
  text?: string;
  verification?: SubtitleVerification;
} & (
  | { dataSource: "subtitle" | "ai_subtitle"; asr?: never }
  | { dataSource: "asr"; asr: NonNullable<VideoTranscriptData["asr"]> }
);
export type TranscriptResolution =
  | { kind: "track"; track: TranscriptTrack }
  | { kind: "absent"; reason: string; verification?: SubtitleVerification };

interface Entry {
  coverage?: RecognitionRange & { key: string };
  part: ResolvedPart;
  track: TranscriptTrack;
  scope: CredentialScope;
  bvid: string;
  bytes: number;
  expiresAt: number;
}

type Outcome = { result: TranscriptResolution } | { error: unknown };

interface Waiter {
  settle: (outcome: Outcome) => void;
  onProgress?: AsrProgressObserver;
}

type LoadTrack = (
  signal: AbortSignal, report: AsrProgressObserver, rekey: (key: string) => void,
) => Promise<TranscriptResolution>;

interface Flight {
  key: string;
  controller: AbortController;
  waiters: Set<Waiter>;
  latestProgress?: AsrProgressEvent;
}

const MAX_ENTRIES = 32;
const MAX_BYTES = 8 * 1024 * 1024;
const TTL_MS = 30 * 60 * 1000;
const WHOLE_PART_END_TOLERANCE_SECONDS = 1;

function trackKey(key: string, range?: RecognitionRange) {
  return range ? JSON.stringify([key, range.start_seconds, range.end_seconds]) : key;
}

function stripEphemeralAsrFields(track: TranscriptTrack): TranscriptTrack {
  if (
    track.dataSource !== "asr" ||
    track.asr?.provider !== "faster-whisper" ||
    track.asr.model_reused === undefined
  ) {
    return track;
  }
  const { model_reused: _omitted, ...cachedAsr } = track.asr;
  return { ...track, asr: cachedAsr };
}

interface ChapterEntry {
  chapters: readonly ChapterInfo[];
  expiresAt: number;
}

export class SessionTranscriptCache {
  private entries = new Map<string, Entry>();
  private chapters = new Map<string, ChapterEntry>();
  private flights = new Map<string, Flight>();
  private bytes = 0;

  constructor(private readonly now = Date.now) {}

  private chapterKey(scope: CredentialScope, bvid: string, cid: number): string {
    return JSON.stringify([scope.fingerprint, scope.revision, bvid, cid]);
  }

  getChapters(scope: CredentialScope, bvid: string, cid: number): readonly ChapterInfo[] | undefined {
    const key = this.chapterKey(scope, bvid, cid);
    const entry = this.chapters.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.chapters.delete(key);
      return undefined;
    }
    this.chapters.delete(key);
    this.chapters.set(key, entry);
    return entry.chapters;
  }

  setChapters(scope: CredentialScope, bvid: string, cid: number, chapters: readonly ChapterInfo[]): void {
    const key = this.chapterKey(scope, bvid, cid);
    const now = this.now();
    for (const [existingKey, existing] of this.chapters) {
      if (existing.expiresAt <= now) this.chapters.delete(existingKey);
    }
    this.chapters.delete(key);
    while (this.chapters.size >= MAX_ENTRIES) {
      const oldest = this.chapters.keys().next().value;
      if (oldest === undefined) break;
      this.chapters.delete(oldest);
    }
    this.chapters.set(key, { chapters: [...chapters], expiresAt: now + TTL_MS });
  }

  private delete(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(key, entry);
    }
  }

  getPart(scope: CredentialScope, bvid: string, page?: number): ResolvedPart | undefined {
    this.pruneExpired();
    for (const entry of this.entries.values()) {
      if (entry.scope !== scope || entry.bvid !== bvid) continue;
      const { part } = entry;
      const matches = page === undefined
        ? part.cid === part.videoData.cid
        : part.pages.some((candidate) => candidate.page === page && candidate.cid === part.cid);
      if (matches) return part;
    }
    return undefined;
  }

  get(key: string, range?: RecognitionRange): TranscriptTrack | undefined {
    if (range) {
      const full = this.get(key);
      if (full && (full.asr?.provider !== "faster-whisper" ||
          (full.asr.processed_seconds !== undefined &&
            full.asr.processed_seconds + WHOLE_PART_END_TOLERANCE_SECONDS >= range.end_seconds))) return full;
      this.pruneExpired();
      for (const [id, { coverage }] of this.entries) {
        if (coverage?.key === key && coverage.start_seconds <= range.start_seconds &&
            coverage.end_seconds >= range.end_seconds) return this.get(id);
      }
      return undefined;
    }
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.delete(key, entry);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.track;
  }

  private store(
    key: string,
    entry: Omit<Entry, "bytes" | "expiresAt">,
  ): void {
    const sanitizedEntry: Omit<Entry, "bytes" | "expiresAt"> = {
      ...entry,
      track: stripEphemeralAsrFields(entry.track),
    };
    const bytes = Buffer.byteLength(JSON.stringify([key, sanitizedEntry]));
    if (bytes > MAX_BYTES || (sanitizedEntry.track.segments.length === 0 && !sanitizedEntry.track.text)) return;
    this.pruneExpired();
    const previous = this.entries.get(key);
    if (previous) this.delete(key, previous);
    for (const [oldestKey, oldest] of this.entries) {
      if (this.entries.size < MAX_ENTRIES && this.bytes + bytes <= MAX_BYTES) break;
      this.delete(oldestKey, oldest);
    }
    this.entries.set(key, { ...sanitizedEntry, bytes, expiresAt: this.now() + TTL_MS });
    this.bytes += bytes;
  }

  resolve(
    key: string,
    scope: CredentialScope,
    bvid: string,
    part: ResolvedPart,
    load: LoadTrack,
    signal?: AbortSignal,
    onProgress?: AsrProgressObserver,
    { automatic, range }: { automatic?: "smart"; range?: RecognitionRange } = {},
  ): Promise<TranscriptResolution> {
    throwIfAborted(signal);
    const cached = this.get(key, range);
    if (cached) return Promise.resolve({ kind: "track", track: cached });

    const workKey = (id: string) => (automatic ? automatic + ":" : "") + trackKey(id, range);
    const flight = this.flights.get(workKey(key)) ?? this.startFlight(key, scope, bvid, part, load, workKey, range);
    return new Promise((resolve, reject) => {
      const settle = (outcome: Outcome) => {
        signal?.removeEventListener("abort", onAbort);
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.result);
      };
      const waiter: Waiter = { settle, onProgress };
      const onAbort = () => {
        flight.waiters.delete(waiter);
        if (flight.waiters.size === 0 && this.flights.get(flight.key) === flight) {
          this.flights.delete(flight.key);
          flight.controller.abort(createAbortError());
        }
        reject(createAbortError());
      };
      flight.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (flight.latestProgress) onProgress?.(flight.latestProgress);
    });
  }

  private startFlight(
    key: string,
    scope: CredentialScope,
    bvid: string,
    part: ResolvedPart,
    load: LoadTrack,
    workKey: (key: string) => string,
    range?: RecognitionRange,
  ): Flight {
    const flight: Flight = { key: workKey(key), controller: new AbortController(), waiters: new Set() };
    this.flights.set(flight.key, flight);
    const { signal } = flight.controller;
    const rekey = (next: string) => {
      throwIfAborted(signal);
      if (this.flights.has(workKey(next))) throw createAbortError();
      this.flights.delete(flight.key);
      key = next;
      flight.key = workKey(next);
      this.flights.set(flight.key, flight);
    };
    const finish = (outcome: Outcome) => {
      if (this.flights.get(flight.key) !== flight) return;
      this.flights.delete(flight.key);
      for (const waiter of flight.waiters) waiter.settle(outcome);
      flight.waiters.clear();
    };
    void runWithOperationSignal(signal, async () => {
      await Promise.resolve();
      throwIfAborted(signal);
      const result = await load(signal, (event) => {
        flight.latestProgress = event;
        for (const waiter of flight.waiters) waiter.onProgress?.(event);
      }, rekey);
      throwIfAborted(signal);
      if (credentialManager.getCredentialScope() !== scope) throw createAbortError();
      if (result.kind === "track") this.store(trackKey(key, range), {
        scope, bvid, part, track: result.track, ...(range && { coverage: { key, ...range } }),
      });
      return result;
    }).then((result) => finish({ result }), (error: unknown) => finish({ error }));
    return flight;
  }

  clear(): void {
    this.entries.clear();
    this.chapters.clear();
    this.bytes = 0;
    for (const flight of this.flights.values()) {
      const error = createAbortError();
      flight.controller.abort(error);
      for (const waiter of flight.waiters) waiter.settle({ error });
      flight.waiters.clear();
    }
    this.flights.clear();
  }
}

export const sessionTranscriptCache = new SessionTranscriptCache(() => Date.now());
