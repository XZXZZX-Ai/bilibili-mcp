import fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_AUDIO_STAGING_MAX_BYTES,
  SESSION_AUDIO_STAGING_TTL_MS,
  SessionAudioStaging,
  type StagedAudioKey,
  type StagedAudioLease,
} from "../src/asr/audio-staging.js";

const tempRoots: string[] = [];

function createTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bilibili-mcp-staging-test-"));
  tempRoots.push(dir);
  return dir;
}

function writeTempAudio(dir: string, name: string, bytes: number | Buffer): string {
  const filePath = path.join(dir, name);
  const content = typeof bytes === "number" ? Buffer.alloc(bytes, 0x61) : bytes;
  fs.writeFileSync(filePath, content);
  return filePath;
}

function listStageFiles(stageDir: string | undefined): string[] {
  if (stageDir === undefined || !fs.existsSync(stageDir)) return [];
  return fs.readdirSync(stageDir);
}

function totalStageBytes(stageDir: string | undefined): number {
  if (stageDir === undefined || !fs.existsSync(stageDir)) return 0;
  let total = 0;
  for (const name of fs.readdirSync(stageDir)) {
    const stat = fs.lstatSync(path.join(stageDir, name));
    if (stat.isFile()) total += stat.size;
  }
  return total;
}

function makeErrno(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`Simulated ${code}`);
  error.code = code;
  return error;
}

function tryCreateFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw error;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("SessionAudioStaging", () => {
  it("exports expected defaults and validates options", () => {
    expect(SESSION_AUDIO_STAGING_MAX_BYTES).toBe(128 * 1024 * 1024);
    expect(SESSION_AUDIO_STAGING_TTL_MS).toBe(5 * 60 * 1000);

    expect(() => new SessionAudioStaging({ maxBytes: 0 })).toThrow(RangeError);
    expect(() => new SessionAudioStaging({ maxBytes: -1 })).toThrow(RangeError);
    expect(() => new SessionAudioStaging({ maxBytes: SESSION_AUDIO_STAGING_MAX_BYTES + 1 })).toThrow(RangeError);
    expect(() => new SessionAudioStaging({ idleTtlMs: 0 })).toThrow(RangeError);
    expect(() => new SessionAudioStaging({ idleTtlMs: Number.NaN })).toThrow(RangeError);
  });

  it("lazily creates a private stage dir and reuses a single slot across consecutive range leases", async () => {
    const root = createTempRoot();
    const baseTempDir = path.join(root, "stage-base");
    const staging = new SessionAudioStaging({ baseTempDir, maxBytes: 4096 });
    const key: StagedAudioKey = {
      scopeFingerprint: "sessdata-secret-fingerprint-1234",
      bvid: "BV1xx411c7mD",
      cid: 987654,
    };

    try {
      expect(staging.getStageDir()).toBeUndefined();
      expect(staging.getActiveKey()).toBeUndefined();
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(staging.getStageDir()).toBeUndefined();

      const payload = Buffer.from("m4a-fixture-payload-bytes");
      const srcPath = writeTempAudio(root, "audio.m4a", payload);
      expect(await staging.promoteFromTemp(srcPath, key)).toBe(true);
      expect(fs.existsSync(srcPath)).toBe(false);

      const stageDir = staging.getStageDir();
      expect(stageDir).toBeDefined();
      expect(path.dirname(stageDir!)).toBe(path.resolve(baseTempDir));
      expect(path.basename(stageDir!)).toMatch(/^bilibili-mcp-stage-/);

      const files = listStageFiles(stageDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^slot-[0-9a-f-]{36}\.m4a$/);
      const stagedFullPath = path.join(stageDir!, files[0]);
      expect(stagedFullPath).not.toContain(key.bvid);
      expect(stagedFullPath).not.toContain(String(key.cid));
      expect(stagedFullPath).not.toContain(key.scopeFingerprint);

      if (process.platform !== "win32") {
        expect(fs.lstatSync(stageDir!).mode & 0o077).toBe(0);
        expect(fs.lstatSync(stagedFullPath).mode & 0o077).toBe(0);
      }

      const lease1 = await staging.acquireLease(key);
      expect(lease1).toBeDefined();
      expect(lease1!.audioPath).toBe(stagedFullPath);
      expect(lease1!.bytes).toBe(payload.byteLength);
      expect(fs.readFileSync(lease1!.audioPath).equals(payload)).toBe(true);

      const lease2 = await staging.acquireLease(key);
      expect(lease2).toBeDefined();
      expect(lease2!.audioPath).toBe(lease1!.audioPath);

      await Promise.all([lease1!.release(), lease1!.release()]);
      expect(listStageFiles(stageDir)).toHaveLength(1);
      await lease2!.release();

      const lease3 = await staging.acquireLease(key);
      expect(lease3).toBeDefined();
      expect(lease3!.audioPath).toBe(stagedFullPath);
      await lease3!.release();
    } finally {
      await staging.dispose();
    }
  });

  it("enforces strict credential scope isolation and immediate invalidation", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "base"), maxBytes: 4096 });
    const keyA: StagedAudioKey = { scopeFingerprint: "scope-user-a", bvid: "BV1Q5411W7b1", cid: 101 };
    const keyB: StagedAudioKey = { scopeFingerprint: "scope-user-b", bvid: "BV1Q5411W7b1", cid: 101 };
    const keyDiffCid: StagedAudioKey = { scopeFingerprint: "scope-user-a", bvid: "BV1Q5411W7b1", cid: 102 };

    try {
      const file1 = writeTempAudio(root, "a1.m4a", 64);
      expect(await staging.promoteFromTemp(file1, keyA)).toBe(true);
      const stageDir = staging.getStageDir();

      expect(await staging.acquireLease(keyB)).toBeUndefined();
      expect(await staging.acquireLease(keyDiffCid)).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.invalidateForScope("scope-user-a");
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);
      expect(await staging.acquireLease(keyA)).toBeUndefined();

      const file2 = writeTempAudio(root, "a2.m4a", 64);
      expect(await staging.promoteFromTemp(file2, keyA)).toBe(true);
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.invalidateForScope("scope-user-b");
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);
      expect(await staging.acquireLease(keyA)).toBeUndefined();
    } finally {
      await staging.dispose();
    }
  });

  it("deletes immediately on clearForWholePart, evictIfDifferentPart, replacement, clear, dispose, and disposeSync", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "base"), maxBytes: 4096 });
    const part1: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1part100001", cid: 1 };
    const part2: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1part200002", cid: 2 };

    try {
      expect(await staging.promoteFromTemp(writeTempAudio(root, "p1.m4a", 32), part1)).toBe(true);
      const stageDir = staging.getStageDir()!;
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.clearForWholePart(part2);
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.clearForWholePart(part1);
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "p1b.m4a", 40), part1)).toBe(true);
      await staging.evictIfDifferentPart(part1);
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.evictIfDifferentPart(part2);
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "p1c.m4a", 48), part1)).toBe(true);
      const firstFile = listStageFiles(stageDir)[0];
      expect(await staging.promoteFromTemp(writeTempAudio(root, "p2.m4a", 52), part2)).toBe(true);
      const afterReplaceFiles = listStageFiles(stageDir);
      expect(afterReplaceFiles).toHaveLength(1);
      expect(afterReplaceFiles[0]).not.toBe(firstFile);
      expect(staging.getActiveKey()).toEqual(part2);

      await staging.clear();
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "p2b.m4a", 24), part2)).toBe(true);
      expect(listStageFiles(stageDir)).toHaveLength(1);
      await staging.dispose();
      expect(fs.existsSync(stageDir)).toBe(false);
      expect(staging.getStageDir()).toBeUndefined();
      expect(await staging.promoteFromTemp(writeTempAudio(root, "after-dispose.m4a", 24), part2)).toBe(false);
    } finally {
      await staging.dispose();
    }

    const syncStaging = new SessionAudioStaging({ baseTempDir: path.join(root, "sync-base"), maxBytes: 4096 });
    expect(await syncStaging.promoteFromTemp(writeTempAudio(root, "sync.m4a", 30), part1)).toBe(true);
    const syncDir = syncStaging.getStageDir()!;
    expect(listStageFiles(syncDir)).toHaveLength(1);
    syncStaging.disposeSync();
    expect(syncStaging.getActiveKey()).toBeUndefined();
    expect(syncStaging.getStageDir()).toBeUndefined();
    expect(fs.existsSync(syncDir)).toBe(false);
  });

  it("evicts on idle TTL expiry and pauses TTL while a lease is held", async () => {
    const root = createTempRoot();
    let nowMs = 1_000;
    const staging = new SessionAudioStaging({
      baseTempDir: path.join(root, "ttl-base"),
      maxBytes: 4096,
      idleTtlMs: 60,
      now: () => nowMs,
    });
    const key: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1ttl0000001", cid: 11 };

    try {
      expect(await staging.promoteFromTemp(writeTempAudio(root, "t1.m4a", 32), key)).toBe(true);
      const stageDir = staging.getStageDir()!;
      const lease = await staging.acquireLease(key);
      expect(lease).toBeDefined();

      nowMs += 500;
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(staging.getActiveKey()).toEqual(key);
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await lease!.release();
      const leaseAgain = await staging.acquireLease(key);
      expect(leaseAgain).toBeDefined();
      await leaseAgain!.release();

      const stagingAuto = new SessionAudioStaging({
        baseTempDir: path.join(root, "ttl-auto"),
        maxBytes: 4096,
        idleTtlMs: 40,
      });
      try {
        expect(await stagingAuto.promoteFromTemp(writeTempAudio(root, "t2.m4a", 32), key)).toBe(true);
        const autoDir = stagingAuto.getStageDir()!;
        expect(listStageFiles(autoDir)).toHaveLength(1);
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(stagingAuto.getActiveKey()).toBeUndefined();
        expect(listStageFiles(autoDir)).toHaveLength(0);
      } finally {
        await stagingAuto.dispose();
      }

      const stagingClock = new SessionAudioStaging({
        baseTempDir: path.join(root, "ttl-clock"),
        maxBytes: 4096,
        idleTtlMs: 60_000,
        now: () => nowMs,
      });
      try {
        expect(await stagingClock.promoteFromTemp(writeTempAudio(root, "t3.m4a", 32), key)).toBe(true);
        const clockDir = stagingClock.getStageDir()!;
        nowMs += 60_000;
        expect(await stagingClock.acquireLease(key)).toBeUndefined();
        expect(stagingClock.getActiveKey()).toBeUndefined();
        expect(listStageFiles(clockDir)).toHaveLength(0);
      } finally {
        await stagingClock.dispose();
      }
    } finally {
      await staging.dispose();
    }
  });

  it("rejects oversized or invalid source files without mutating an existing slot", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "size-base"), maxBytes: 128 });
    const key1: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1size000001", cid: 1 };
    const key2: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1size000002", cid: 2 };

    try {
      const oversizedBeforeInit = writeTempAudio(root, "too-big-0.m4a", 129);
      expect(await staging.promoteFromTemp(oversizedBeforeInit, key1)).toBe(false);
      expect(staging.getStageDir()).toBeUndefined();

      expect(await staging.promoteFromTemp(writeTempAudio(root, "ok.m4a", 128), key1)).toBe(true);
      const stageDir = staging.getStageDir()!;
      const originalFiles = listStageFiles(stageDir);
      expect(originalFiles).toHaveLength(1);

      const tooBig = writeTempAudio(root, "too-big.m4a", 129);
      const emptyFile = writeTempAudio(root, "empty.m4a", 0);
      const missingFile = path.join(root, "missing.m4a");
      const subDir = path.join(root, "not-a-file");
      fs.mkdirSync(subDir);

      const hardlinkTarget = writeTempAudio(root, "hardlink-src.m4a", 32);
      const hardlinkCopy = path.join(root, "hardlink-dup.m4a");
      fs.linkSync(hardlinkTarget, hardlinkCopy);

      expect(await staging.promoteFromTemp(tooBig, key2)).toBe(false);
      expect(await staging.promoteFromTemp(emptyFile, key2)).toBe(false);
      expect(await staging.promoteFromTemp(missingFile, key2)).toBe(false);
      expect(await staging.promoteFromTemp(subDir, key2)).toBe(false);
      expect(await staging.promoteFromTemp(hardlinkTarget, key2)).toBe(false);

      const symlinkSource = writeTempAudio(root, "sym-target.m4a", 32);
      const symlinkPath = path.join(root, "sym-link.m4a");
      if (tryCreateFileSymlink(symlinkSource, symlinkPath)) {
        expect(await staging.promoteFromTemp(symlinkPath, key2)).toBe(false);
      } else {
        const realLstat = fs.promises.lstat.bind(fs.promises);
        const lstatSpy = vi.spyOn(fs.promises, "lstat").mockImplementation(async (target, opts) => {
          const stat = await realLstat(target, opts as Parameters<typeof fs.promises.lstat>[1]);
          if (path.resolve(String(target)) === path.resolve(symlinkSource)) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              isSymbolicLink: () => true,
              isFile: () => false,
            });
          }
          return stat;
        });
        expect(await staging.promoteFromTemp(symlinkSource, key2)).toBe(false);
        lstatSpy.mockRestore();
      }

      expect(staging.getActiveKey()).toEqual(key1);
      expect(listStageFiles(stageDir)).toEqual(originalFiles);
      const lease = await staging.acquireLease(key1);
      expect(lease).toBeDefined();
      expect(lease!.bytes).toBe(128);
      await lease!.release();
    } finally {
      await staging.dispose();
    }
  });

  it("detects staged file tampering (content, mtime, ino, hardlink, missing, symlink) and evicts", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "tamper-base"), maxBytes: 512 });
    const key: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1tamper0001", cid: 7 };

    try {
      expect(await staging.promoteFromTemp(writeTempAudio(root, "v1.m4a", 32), key)).toBe(true);
      const stageDir = staging.getStageDir()!;
      let stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      fs.appendFileSync(stagedFile, Buffer.from("tampered"));
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "v2.m4a", 32), key)).toBe(true);
      stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(stagedFile, past, past);
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "v3.m4a", 32), key)).toBe(true);
      stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      const hardlinkOutside = path.join(root, "external-hardlink.m4a");
      fs.linkSync(stagedFile, hardlinkOutside);
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "v4.m4a", 32), key)).toBe(true);
      stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      const replacement = writeTempAudio(root, "replacement.m4a", 32);
      const statBefore = fs.lstatSync(stagedFile);
      fs.unlinkSync(stagedFile);
      fs.renameSync(replacement, stagedFile);
      fs.utimesSync(stagedFile, statBefore.atime, statBefore.mtime);
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "v5.m4a", 32), key)).toBe(true);
      stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      fs.unlinkSync(stagedFile);
      expect(await staging.acquireLease(key)).toBeUndefined();
      expect(staging.getActiveKey()).toBeUndefined();

      expect(await staging.promoteFromTemp(writeTempAudio(root, "v6.m4a", 32), key)).toBe(true);
      stagedFile = path.join(stageDir, listStageFiles(stageDir)[0]);
      const externalTarget = writeTempAudio(root, "external-secret.m4a", 32);
      fs.unlinkSync(stagedFile);
      if (tryCreateFileSymlink(externalTarget, stagedFile)) {
        expect(await staging.acquireLease(key)).toBeUndefined();
        expect(listStageFiles(stageDir)).toHaveLength(0);
        expect(fs.existsSync(externalTarget)).toBe(true);
      } else {
        await staging.clear();
        expect(await staging.promoteFromTemp(writeTempAudio(root, "v6-sim.m4a", 32), key)).toBe(true);
        const simPath = path.join(stageDir, listStageFiles(stageDir)[0]);
        const realLstat = fs.promises.lstat.bind(fs.promises);
        const lstatSpy = vi.spyOn(fs.promises, "lstat").mockImplementation(async (target, opts) => {
          const stat = await realLstat(target, opts as Parameters<typeof fs.promises.lstat>[1]);
          if (path.resolve(String(target)) === path.resolve(simPath)) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              isSymbolicLink: () => true,
              isFile: () => false,
            });
          }
          return stat;
        });
        expect(await staging.acquireLease(key)).toBeUndefined();
        lstatSpy.mockRestore();
        expect(listStageFiles(stageDir)).toHaveLength(0);
      }
    } finally {
      await staging.dispose();
    }
  });

  it("falls back to bounded copy + 0600 + source unlink on EXDEV", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "exdev-base"), maxBytes: 2048 });
    const key: StagedAudioKey = { scopeFingerprint: "anon", bvid: "BV1exdev00001", cid: 9 };

    try {
      const payload = Buffer.from("cross-device-audio-bytes-0123456789");
      const srcPath = writeTempAudio(root, "cross-dev.m4a", payload);
      vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(makeErrno("EXDEV"));

      expect(await staging.promoteFromTemp(srcPath, key)).toBe(true);
      expect(fs.existsSync(srcPath)).toBe(false);
      const lease = await staging.acquireLease(key);
      expect(lease).toBeDefined();
      expect(lease!.bytes).toBe(payload.byteLength);
      expect(fs.readFileSync(lease!.audioPath).equals(payload)).toBe(true);
      await lease!.release();
    } finally {
      await staging.dispose();
    }
  });

  it("handles Windows EBUSY/EPERM deferred lease deletes and bounded retry cleanup", async () => {
    const root = createTempRoot();
    let failCount = 0;
    const faultQueue: string[] = [];
    const unlinkCalls: string[] = [];
    const staging = new SessionAudioStaging({
      baseTempDir: path.join(root, "ebusy-base"),
      maxBytes: 4096,
      unlinkFn: async (targetPath: string) => {
        unlinkCalls.push(targetPath);
        const nextFault = faultQueue.shift();
        if (nextFault !== undefined) {
          failCount += 1;
          throw makeErrno(nextFault);
        }
        await fs.promises.unlink(targetPath);
      },
    });
    const key1: StagedAudioKey = { scopeFingerprint: "scope-1", bvid: "BV1win0000001", cid: 1 };
    const key2: StagedAudioKey = { scopeFingerprint: "scope-1", bvid: "BV1win0000002", cid: 2 };

    try {
      expect(await staging.promoteFromTemp(writeTempAudio(root, "leased.m4a", 64), key1)).toBe(true);
      const stageDir = staging.getStageDir()!;
      const lease = await staging.acquireLease(key1);
      expect(lease).toBeDefined();

      await staging.clearForWholePart(key1);
      expect(staging.getActiveKey()).toBeUndefined();
      expect(fs.existsSync(lease!.audioPath)).toBe(true);
      expect(unlinkCalls).toHaveLength(0);

      faultQueue.push("EBUSY", "EPERM");
      await lease!.release();
      expect(failCount).toBe(2);
      expect(unlinkCalls).toHaveLength(3);
      expect(listStageFiles(stageDir)).toHaveLength(0);

      expect(await staging.promoteFromTemp(writeTempAudio(root, "stubborn.m4a", 64), key1)).toBe(true);
      faultQueue.push("EBUSY", "EBUSY", "EBUSY", "EBUSY");
      await staging.clear();
      expect(staging.getActiveKey()).toBeUndefined();
      expect(listStageFiles(stageDir)).toHaveLength(1);

      faultQueue.push("EBUSY", "EBUSY", "EBUSY", "EBUSY");
      expect(await staging.promoteFromTemp(writeTempAudio(root, "blocked.m4a", 64), key2)).toBe(false);
      expect(listStageFiles(stageDir)).toHaveLength(1);

      await staging.dispose();
      expect(fs.existsSync(stageDir)).toBe(false);
    } finally {
      await staging.dispose();
    }

    const leasedDisposeStaging = new SessionAudioStaging({
      baseTempDir: path.join(root, "dispose-while-leased"),
      maxBytes: 4096,
    });
    expect(await leasedDisposeStaging.promoteFromTemp(writeTempAudio(root, "held.m4a", 64), key1)).toBe(true);
    const heldDir = leasedDisposeStaging.getStageDir()!;
    const heldLease = await leasedDisposeStaging.acquireLease(key1);
    expect(heldLease).toBeDefined();
    await leasedDisposeStaging.dispose();
    expect(fs.existsSync(heldLease!.audioPath)).toBe(true);
    await heldLease!.release();
    expect(fs.existsSync(heldDir)).toBe(false);
  });

  it("serializes concurrent mutating operations without exceeding one staged file", async () => {
    const root = createTempRoot();
    const staging = new SessionAudioStaging({ baseTempDir: path.join(root, "race-base"), maxBytes: 4096 });

    try {
      const files = Array.from({ length: 8 }, (_, index) =>
        writeTempAudio(root, `race-${index}.m4a`, 32 + index),
      );
      const results = await Promise.all(
        files.map((filePath, index) =>
          staging.promoteFromTemp(filePath, {
            scopeFingerprint: index % 2 === 0 ? "scope-a" : "scope-b",
            bvid: `BV1race00000${index}`,
            cid: index + 1,
          }),
        ),
      );
      expect(results).toHaveLength(8);
      expect(results.filter(Boolean).length).toBeGreaterThan(0);

      const stageDir = staging.getStageDir()!;
      expect(listStageFiles(stageDir).length).toBeLessThanOrEqual(1);
    } finally {
      await staging.dispose();
    }
  });

  it("preserves single-slot, size ceiling, scope isolation, and cleanup invariants across random operation sequences", async () => {
    const scopes = ["anon", "scope-alpha", "scope-beta"] as const;
    const bvids = ["BV1prop000001", "BV1prop000002", "BV1prop000003"] as const;
    const cids = [1, 2] as const;

    const keyArb = fc.record({
      scopeFingerprint: fc.constantFrom(...scopes),
      bvid: fc.constantFrom(...bvids),
      cid: fc.constantFrom(...cids),
    });

    type Step =
      | { kind: "promote"; key: StagedAudioKey; bytes: number }
      | { kind: "acquire"; key: StagedAudioKey }
      | { kind: "release" }
      | { kind: "wholePart"; key: StagedAudioKey }
      | { kind: "evictDifferent"; key: StagedAudioKey }
      | { kind: "invalidate"; scope: string }
      | { kind: "ttlTick"; deltaMs: number }
      | { kind: "ebusy"; active: boolean }
      | { kind: "clear" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("promote" as const), key: keyArb, bytes: fc.integer({ min: 0, max: 320 }) }),
      fc.record({ kind: fc.constant("acquire" as const), key: keyArb }),
      fc.record({ kind: fc.constant("release" as const) }),
      fc.record({ kind: fc.constant("wholePart" as const), key: keyArb }),
      fc.record({ kind: fc.constant("evictDifferent" as const), key: keyArb }),
      fc.record({ kind: fc.constant("invalidate" as const), scope: fc.constantFrom(...scopes) }),
      fc.record({ kind: fc.constant("ttlTick" as const), deltaMs: fc.integer({ min: 0, max: 2_000 }) }),
      fc.record({ kind: fc.constant("ebusy" as const), active: fc.boolean() }),
      fc.record({ kind: fc.constant("clear" as const) }),
    );

    let observedPromotions = 0;
    let observedCrossScopeBlocks = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 4, maxLength: 24 }), async (steps) => {
        const root = createTempRoot();
        const maxBytes = 256;
        let nowMs = 10_000;
        let ebusyActive = false;
        let fileCounter = 0;
        const openLeases: StagedAudioLease[] = [];

        const staging = new SessionAudioStaging({
          baseTempDir: path.join(root, "prop-base"),
          maxBytes,
          idleTtlMs: 1_000,
          now: () => nowMs,
          unlinkFn: async (targetPath: string) => {
            if (ebusyActive) {
              ebusyActive = false;
              throw makeErrno("EBUSY");
            }
            await fs.promises.unlink(targetPath);
          },
        });

        try {
          expect(steps.length).toBeGreaterThanOrEqual(4);
          for (const step of steps) {
            switch (step.kind) {
              case "promote": {
                fileCounter += 1;
                const src = writeTempAudio(root, `src-${fileCounter}.m4a`, step.bytes);
                const promoted = await staging.promoteFromTemp(src, step.key);
                if (step.bytes === 0 || step.bytes > maxBytes) {
                  expect(promoted).toBe(false);
                }
                if (promoted) {
                  observedPromotions += 1;
                }
                break;
              }
              case "acquire": {
                const activeBefore = staging.getActiveKey();
                const lease = await staging.acquireLease(step.key);
                if (activeBefore !== undefined && activeBefore.scopeFingerprint !== step.key.scopeFingerprint) {
                  expect(lease).toBeUndefined();
                }
                if (lease !== undefined) {
                  expect(lease.bytes).toBeGreaterThan(0);
                  expect(lease.bytes).toBeLessThanOrEqual(maxBytes);
                  openLeases.push(lease);
                }
                break;
              }
              case "release": {
                const lease = openLeases.shift();
                if (lease !== undefined) {
                  await lease.release();
                }
                break;
              }
              case "wholePart": {
                await staging.clearForWholePart(step.key);
                break;
              }
              case "evictDifferent": {
                await staging.evictIfDifferentPart(step.key);
                break;
              }
              case "invalidate": {
                await staging.invalidateForScope(step.scope);
                expect(staging.getActiveKey()).toBeUndefined();
                break;
              }
              case "ttlTick": {
                nowMs += step.deltaMs;
                break;
              }
              case "ebusy": {
                ebusyActive = step.active;
                break;
              }
              case "clear": {
                await staging.clear();
                expect(staging.getActiveKey()).toBeUndefined();
                break;
              }
              default: {
                const _exhaustive: never = step;
                throw new Error(`Unexpected step: ${String(_exhaustive)}`);
              }
            }

            const stageDir = staging.getStageDir();
            const files = listStageFiles(stageDir);
            expect(files.length).toBeLessThanOrEqual(1);
            expect(totalStageBytes(stageDir)).toBeLessThanOrEqual(maxBytes);
            if (files.length === 1) {
              const fileName = files[0];
              expect(fileName).toMatch(/^slot-[0-9a-f-]{36}\.m4a$/);
              expect(bvids).toHaveLength(3);
              for (const bvid of bvids) {
                expect(fileName).not.toContain(bvid);
              }
              expect(scopes).toHaveLength(3);
              for (const scope of scopes) {
                expect(fileName).not.toContain(scope);
              }
            }

            const activeKey = staging.getActiveKey();
            if (activeKey !== undefined) {
              const otherScope = scopes.find((candidate) => candidate !== activeKey.scopeFingerprint)!;
              const crossScopeLease = await staging.acquireLease({
                ...activeKey,
                scopeFingerprint: otherScope,
              });
              expect(crossScopeLease).toBeUndefined();
              observedCrossScopeBlocks += 1;
            }
          }
        } finally {
          ebusyActive = false;
          for (const lease of openLeases.splice(0)) {
            await lease.release();
          }
          const stageDirBeforeDispose = staging.getStageDir();
          await staging.dispose();
          expect(listStageFiles(stageDirBeforeDispose)).toHaveLength(0);
          if (stageDirBeforeDispose !== undefined) {
            expect(fs.existsSync(stageDirBeforeDispose)).toBe(false);
          }
        }
      }),
      { numRuns: 40, seed: 20261225 },
    );

    expect(observedPromotions).toBeGreaterThan(0);
    expect(observedCrossScopeBlocks).toBeGreaterThan(0);
  });
});
