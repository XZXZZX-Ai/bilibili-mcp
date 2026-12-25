import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_ASR_AUDIO_BYTES } from "./limits.js";

export const SESSION_AUDIO_STAGING_MAX_BYTES = MAX_ASR_AUDIO_BYTES;
export const SESSION_AUDIO_STAGING_TTL_MS = 5 * 60 * 1000;

const STAGE_DIR_PREFIX = "bilibili-mcp-stage-";
const UNLINK_RETRY_DELAYS_MS = [20, 50, 100] as const;
const COPY_BUFFER_BYTES = 64 * 1024;

export interface StagedAudioKey {
  readonly scopeFingerprint: string;
  readonly bvid: string;
  readonly cid: number;
}

export interface StagedAudioLease {
  readonly audioPath: string;
  readonly bytes: number;
  release(): Promise<void>;
}

export interface SessionAudioStagingOptions {
  readonly maxBytes?: number;
  readonly idleTtlMs?: number;
  readonly baseTempDir?: string;
  readonly now?: () => number;
  readonly unlinkFn?: (targetPath: string) => Promise<void>;
}

interface SlotEntry {
  readonly key: StagedAudioKey;
  readonly audioPath: string;
  readonly bytes: number;
  readonly ino: bigint;
  readonly mtimeMs: bigint;
  readonly mtimeNs: bigint;
  lastUsedAt: number;
  leases: number;
  pendingDelete: boolean;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

function isRetryableUnlinkError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "EBUSY" || code === "EPERM";
}

function keysEqual(a: StagedAudioKey, b: StagedAudioKey): boolean {
  return (
    a.scopeFingerprint === b.scopeFingerprint &&
    a.bvid === b.bvid &&
    a.cid === b.cid
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeLstatBigInt(targetPath: string): Promise<fs.BigIntStats | undefined> {
  try {
    return await fs.promises.lstat(targetPath, { bigint: true });
  } catch {
    return undefined;
  }
}

function isOwnedPrivateDir(stat: fs.BigIntStats | fs.Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (process.platform === "win32") return true;
  if (typeof process.getuid === "function" && Number(stat.uid) !== process.getuid()) {
    return false;
  }
  return (Number(stat.mode) & 0o077) === 0;
}

function isValidRegularAudioStat(stat: fs.BigIntStats, maxBytes: number, checkPrivateMode: boolean): boolean {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
    return false;
  }
  if (stat.size <= 0n || stat.size > BigInt(maxBytes)) {
    return false;
  }
  if (checkPrivateMode && process.platform !== "win32" && (Number(stat.mode) & 0o077) !== 0) {
    return false;
  }
  return true;
}

export class SessionAudioStaging {
  private readonly maxBytes: number;
  private readonly idleTtlMs: number;
  private readonly baseTempDir: string;
  private readonly now: () => number;
  private readonly unlinkFn: (targetPath: string) => Promise<void>;

  private stageDir: string | undefined;
  private slot: SlotEntry | null = null;
  private readonly leasedEntries = new Set<SlotEntry>();
  private readonly pendingDeletes = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: SessionAudioStagingOptions = {}) {
    const maxBytes = options.maxBytes ?? SESSION_AUDIO_STAGING_MAX_BYTES;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes > SESSION_AUDIO_STAGING_MAX_BYTES
    ) {
      throw new RangeError("SessionAudioStaging maxBytes must be a positive integer within the 128 MiB ceiling.");
    }
    const idleTtlMs = options.idleTtlMs ?? SESSION_AUDIO_STAGING_TTL_MS;
    if (!Number.isFinite(idleTtlMs) || idleTtlMs <= 0) {
      throw new RangeError("SessionAudioStaging idleTtlMs must be a positive finite number.");
    }
    this.maxBytes = maxBytes;
    this.idleTtlMs = idleTtlMs;
    this.baseTempDir = path.resolve(options.baseTempDir ?? os.tmpdir());
    this.now = options.now ?? (() => Date.now());
    this.unlinkFn = options.unlinkFn ?? ((targetPath: string) => fs.promises.unlink(targetPath));
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isManagedStageDirPath(dirPath: string): boolean {
    const resolved = path.resolve(dirPath);
    return (
      path.dirname(resolved) === this.baseTempDir &&
      path.basename(resolved).startsWith(STAGE_DIR_PREFIX)
    );
  }

  private isExpired(entry: SlotEntry): boolean {
    return this.now() - entry.lastUsedAt >= this.idleTtlMs;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.slot === null || this.slot.leases > 0) return;
    const expectedSlot = this.slot;
    const elapsed = Math.max(0, this.now() - expectedSlot.lastUsedAt);
    const remaining = Math.max(0, this.idleTtlMs - elapsed);
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) {
        this.idleTimer = undefined;
      }
      void this.evictIfExpired(expectedSlot);
    }, remaining);
    timer.unref();
    this.idleTimer = timer;
  }

  private evictIfExpired(expectedSlot: SlotEntry): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.slot !== expectedSlot || expectedSlot.leases > 0) {
        return;
      }
      if (this.isExpired(expectedSlot)) {
        await this.evictCurrentSlotLocked();
      } else {
        this.armIdleTimer();
      }
    });
  }

  private async verifyStageDirLocked(dirPath: string): Promise<boolean> {
    if (!this.isManagedStageDirPath(dirPath)) return false;
    const stat = await safeLstatBigInt(dirPath);
    return stat !== undefined && isOwnedPrivateDir(stat);
  }

  private async ensureStageDirLocked(): Promise<string> {
    if (this.stageDir !== undefined) {
      if (await this.verifyStageDirLocked(this.stageDir)) {
        return this.stageDir;
      }
      this.stageDir = undefined;
    }
    await fs.promises.mkdir(this.baseTempDir, { recursive: true });
    const created = path.resolve(
      await fs.promises.mkdtemp(path.join(this.baseTempDir, STAGE_DIR_PREFIX)),
    );
    if (process.platform !== "win32") {
      await fs.promises.chmod(created, 0o700);
    }
    const stat = await safeLstatBigInt(created);
    if (!this.isManagedStageDirPath(created) || stat === undefined || !isOwnedPrivateDir(stat)) {
      throw new Error("Refused unsafe session audio staging directory.");
    }
    this.stageDir = created;
    return created;
  }

  private async deleteFileLocked(targetPath: string): Promise<boolean> {
    for (let attempt = 0; attempt <= UNLINK_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await this.unlinkFn(targetPath);
        this.pendingDeletes.delete(targetPath);
        return true;
      } catch (error) {
        if (getErrnoCode(error) === "ENOENT") {
          this.pendingDeletes.delete(targetPath);
          return true;
        }
        if (isRetryableUnlinkError(error) && attempt < UNLINK_RETRY_DELAYS_MS.length) {
          await sleep(UNLINK_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        this.pendingDeletes.add(targetPath);
        return false;
      }
    }
    this.pendingDeletes.add(targetPath);
    return false;
  }

  private async sweepPendingDeletesLocked(): Promise<void> {
    if (this.pendingDeletes.size === 0) return;
    for (const targetPath of [...this.pendingDeletes]) {
      await this.deleteFileLocked(targetPath);
    }
  }

  private async evictCurrentSlotLocked(): Promise<void> {
    const current = this.slot;
    if (current === null) return;
    this.slot = null;
    this.clearIdleTimer();
    if (current.leases > 0) {
      current.pendingDelete = true;
      return;
    }
    await this.deleteFileLocked(current.audioPath);
  }

  private async removeStageDirLocked(): Promise<void> {
    const dir = this.stageDir;
    if (dir === undefined) return;
    if (!this.isManagedStageDirPath(dir)) {
      this.stageDir = undefined;
      return;
    }
    const stat = await safeLstatBigInt(dir);
    if (stat === undefined) {
      this.stageDir = undefined;
      this.pendingDeletes.clear();
      return;
    }
    if (!isOwnedPrivateDir(stat)) {
      this.stageDir = undefined;
      return;
    }
    try {
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 25,
      });
      this.stageDir = undefined;
      this.pendingDeletes.clear();
    } catch {
      // Leave stageDir tracked for a later disposeSync fallback on locked handles.
    }
  }

  private async copyBoundedFallbackLocked(sourcePath: string, targetPath: string): Promise<boolean> {
    let sourceHandle: fs.promises.FileHandle | undefined;
    let targetHandle: fs.promises.FileHandle | undefined;
    let copied = 0;
    const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    try {
      sourceHandle = await fs.promises.open(sourcePath, readFlags);
      const sourceStat = await sourceHandle.stat({ bigint: true });
      if (!isValidRegularAudioStat(sourceStat, this.maxBytes, false)) {
        return false;
      }
      targetHandle = await fs.promises.open(targetPath, "wx", 0o600);
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      while (true) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        copied += bytesRead;
        if (copied > this.maxBytes) {
          return false;
        }
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await targetHandle.write(buffer, offset, bytesRead - offset);
          offset += bytesWritten;
        }
      }
      return copied > 0;
    } catch {
      return false;
    } finally {
      await targetHandle?.close().catch(() => undefined);
      await sourceHandle?.close().catch(() => undefined);
    }
  }

  private async moveIntoStageDirLocked(tempAudioPath: string, targetPath: string): Promise<boolean> {
    try {
      await fs.promises.rename(tempAudioPath, targetPath);
      return true;
    } catch (error) {
      if (getErrnoCode(error) !== "EXDEV") {
        return false;
      }
    }
    const copied = await this.copyBoundedFallbackLocked(tempAudioPath, targetPath);
    if (!copied) {
      await this.deleteFileLocked(targetPath);
      return false;
    }
    try {
      await fs.promises.unlink(tempAudioPath);
    } catch (error) {
      void error;
    }
    return true;
  }

  private releaseEntry(entry: SlotEntry): Promise<void> {
    return this.enqueue(async () => {
      if (entry.leases <= 0) return;
      entry.leases -= 1;
      if (entry.leases > 0) return;
      this.leasedEntries.delete(entry);
      if (entry.pendingDelete || this.slot !== entry || this.disposed) {
        await this.sweepPendingDeletesLocked();
        await this.deleteFileLocked(entry.audioPath);
        if (this.disposed && this.leasedEntries.size === 0) {
          await this.removeStageDirLocked();
        }
        return;
      }
      entry.lastUsedAt = this.now();
      this.armIdleTimer();
    });
  }

  acquireLease(key: StagedAudioKey): Promise<StagedAudioLease | undefined> {
    return this.enqueue(async () => {
      await this.sweepPendingDeletesLocked();
      if (this.disposed || this.slot === null) {
        return undefined;
      }
      if (this.slot.leases === 0 && this.isExpired(this.slot)) {
        await this.evictCurrentSlotLocked();
        return undefined;
      }
      if (!keysEqual(this.slot.key, key)) {
        return undefined;
      }
      const entry = this.slot;
      if (this.stageDir === undefined || !(await this.verifyStageDirLocked(this.stageDir))) {
        this.slot = null;
        this.clearIdleTimer();
        if (entry.leases > 0) {
          entry.pendingDelete = true;
        }
        this.stageDir = undefined;
        return undefined;
      }
      const stat = await safeLstatBigInt(entry.audioPath);
      const untampered =
        stat !== undefined &&
        isValidRegularAudioStat(stat, this.maxBytes, true) &&
        stat.ino === entry.ino &&
        stat.size === BigInt(entry.bytes) &&
        stat.mtimeMs === entry.mtimeMs &&
        stat.mtimeNs === entry.mtimeNs;
      if (!untampered) {
        await this.evictCurrentSlotLocked();
        return undefined;
      }
      entry.leases += 1;
      this.leasedEntries.add(entry);
      this.clearIdleTimer();
      entry.lastUsedAt = this.now();
      let releasePromise: Promise<void> | undefined;
      return {
        audioPath: entry.audioPath,
        bytes: entry.bytes,
        release: () => {
          releasePromise ??= this.releaseEntry(entry);
          return releasePromise;
        },
      };
    });
  }

  evictIfDifferentPart(key: StagedAudioKey): Promise<void> {
    return this.enqueue(async () => {
      await this.sweepPendingDeletesLocked();
      if (this.slot !== null && !keysEqual(this.slot.key, key)) {
        await this.evictCurrentSlotLocked();
      }
    });
  }

  promoteFromTemp(tempAudioPath: string, key: StagedAudioKey): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.disposed) return false;
      const resolvedSource = path.resolve(tempAudioPath);
      if (this.slot !== null && path.resolve(this.slot.audioPath) === resolvedSource) {
        return false;
      }
      const sourceStat = await safeLstatBigInt(resolvedSource);
      if (sourceStat === undefined || !isValidRegularAudioStat(sourceStat, this.maxBytes, false)) {
        return false;
      }

      await this.sweepPendingDeletesLocked();
      await this.evictCurrentSlotLocked();
      if (this.leasedEntries.size > 0 || this.pendingDeletes.size > 0) {
        return false;
      }

      const stageDir = await this.ensureStageDirLocked();
      const targetPath = path.join(stageDir, `slot-${randomUUID()}.m4a`);
      const moved = await this.moveIntoStageDirLocked(resolvedSource, targetPath);
      if (!moved) {
        return false;
      }

      const preChmodStat = await safeLstatBigInt(targetPath);
      if (preChmodStat === undefined || !isValidRegularAudioStat(preChmodStat, this.maxBytes, false)) {
        await this.deleteFileLocked(targetPath);
        return false;
      }

      try {
        await fs.promises.chmod(targetPath, 0o600);
      } catch {
        await this.deleteFileLocked(targetPath);
        return false;
      }

      const stagedStat = await safeLstatBigInt(targetPath);
      if (stagedStat === undefined || !isValidRegularAudioStat(stagedStat, this.maxBytes, true)) {
        await this.deleteFileLocked(targetPath);
        return false;
      }

      this.slot = {
        key: {
          scopeFingerprint: key.scopeFingerprint,
          bvid: key.bvid,
          cid: key.cid,
        },
        audioPath: targetPath,
        bytes: Number(stagedStat.size),
        ino: stagedStat.ino,
        mtimeMs: stagedStat.mtimeMs,
        mtimeNs: stagedStat.mtimeNs,
        lastUsedAt: this.now(),
        leases: 0,
        pendingDelete: false,
      };
      this.armIdleTimer();
      return true;
    });
  }

  clearForWholePart(key: StagedAudioKey): Promise<void> {
    return this.enqueue(async () => {
      await this.sweepPendingDeletesLocked();
      if (this.slot !== null && keysEqual(this.slot.key, key)) {
        await this.evictCurrentSlotLocked();
      }
    });
  }

  invalidateForScope(_scopeFingerprint: string): Promise<void> {
    return this.enqueue(async () => {
      await this.sweepPendingDeletesLocked();
      if (this.slot !== null) {
        await this.evictCurrentSlotLocked();
      }
    });
  }

  clear(): Promise<void> {
    return this.enqueue(async () => {
      await this.sweepPendingDeletesLocked();
      await this.evictCurrentSlotLocked();
    });
  }

  dispose(): Promise<void> {
    return this.enqueue(async () => {
      this.disposed = true;
      this.clearIdleTimer();
      await this.sweepPendingDeletesLocked();
      await this.evictCurrentSlotLocked();
      if (this.leasedEntries.size === 0) {
        await this.removeStageDirLocked();
      }
    });
  }

  disposeSync(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.slot = null;
    this.leasedEntries.clear();
    this.pendingDeletes.clear();
    const dir = this.stageDir;
    this.stageDir = undefined;
    if (dir === undefined || !this.isManagedStageDirPath(dir)) {
      return;
    }
    try {
      const stat = fs.lstatSync(dir);
      if (!isOwnedPrivateDir(stat)) return;
      fs.rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 25,
      });
    } catch (error) {
      void error;
    }
  }

  getActiveKey(): StagedAudioKey | undefined {
    return this.slot === null ? undefined : { ...this.slot.key };
  }

  getStageDir(): string | undefined {
    return this.stageDir;
  }
}
