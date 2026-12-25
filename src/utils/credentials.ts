/**
 * 凭证管理模块
 * 用于安全地存储和管理用户的登录凭证
 */

import fs from "fs";
import path from "path";
import os from "os";
import { createHash, randomUUID } from "node:crypto";

export type CredentialSource = "env" | "global_config" | "none";

export interface BilibiliCredentials {
  sessdata: string;
  bili_jct: string;
  dedeuserid: string;
  expiresAt: number;
}

export interface CredentialScope {
  readonly fingerprint: string;
  readonly revision: number;
}

type ConfigFileSignature = Pick<fs.Stats, "mtimeMs" | "size" | "ino" | "ctimeMs">;

type CachedCredentials = {
  source: "memory" | "env" | "global_config";
  credentials: BilibiliCredentials;
};

const COOKIE_VALUE_PATTERN = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/;

export function isCookieValue(value: unknown): value is string {
  return typeof value === "string" && COOKIE_VALUE_PATTERN.test(value);
}

function parseFileCredentials(raw: string): BilibiliCredentials | null {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return null;
  if (
    !("sessdata" in parsed) || !isCookieValue(parsed.sessdata) ||
    !("bili_jct" in parsed) || !isCookieValue(parsed.bili_jct) ||
    !("dedeuserid" in parsed) || !isCookieValue(parsed.dedeuserid) ||
    !("expiresAt" in parsed) || typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt)
  ) {
    return null;
  }
  return {
    sessdata: parsed.sessdata,
    bili_jct: parsed.bili_jct,
    dedeuserid: parsed.dedeuserid,
    expiresAt: parsed.expiresAt,
  };
}

/** 全局配置文件路径: ~/.bilibili-mcp/config.json */
export const GLOBAL_CONFIG_DIR = path.join(os.homedir(), ".bilibili-mcp");
export const GLOBAL_CONFIG_FILE = path.join(GLOBAL_CONFIG_DIR, "config.json");

export class CredentialManager {
  private static instance: CredentialManager;
  private active: CachedCredentials | null = null;
  private scopedCredentials: BilibiliCredentials | null = null;
  private scope: CredentialScope = { fingerprint: "anon", revision: 0 };
  private readonly scopeListeners = new Set<(scope: CredentialScope) => void>();
  private pinnedCredentials: BilibiliCredentials | null = null;
  private fileCache: { signature: ConfigFileSignature; credentials: BilibiliCredentials | null } | null = null;

  private constructor() {}

  static getInstance(): CredentialManager {
    if (!CredentialManager.instance) {
      CredentialManager.instance = new CredentialManager();
    }
    return CredentialManager.instance;
  }

  onScopeChange(cb: (scope: CredentialScope) => void): () => void {
    this.scopeListeners.add(cb);
    return () => {
      this.scopeListeners.delete(cb);
    };
  }

  loadFromEnv(): BilibiliCredentials | null {
    const sessdata = process.env.BILIBILI_SESSDATA;
    const bili_jct = process.env.BILIBILI_BILI_JCT;
    const dedeuserid = process.env.BILIBILI_DEDEUSERID;

    if (!sessdata || !bili_jct || !dedeuserid) {
      return null;
    }

    const cached = this.active?.source === "env" ? this.active.credentials : null;
    if (cached?.sessdata === sessdata && cached.bili_jct === bili_jct && cached.dedeuserid === dedeuserid) {
      return cached;
    }

    return {
      sessdata,
      bili_jct,
      dedeuserid,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    };
  }

  loadFromFile(): BilibiliCredentials | null {
    try {
      const stat = fs.statSync(GLOBAL_CONFIG_FILE);
      if (!stat.isFile()) {
        this.fileCache = null;
        return null;
      }
      const { mtimeMs, size, ino, ctimeMs } = stat;
      const cached = this.fileCache;
      if (
        cached &&
        cached.signature.mtimeMs === mtimeMs &&
        cached.signature.size === size &&
        cached.signature.ino === ino &&
        cached.signature.ctimeMs === ctimeMs
      ) {
        return cached.credentials;
      }
      const credentials = parseFileCredentials(fs.readFileSync(GLOBAL_CONFIG_FILE, "utf8"));
      this.fileCache = { signature: { mtimeMs, size, ino, ctimeMs }, credentials };
      return credentials;
    } catch {
      this.fileCache = null;
      return null;
    }
  }

  /**
   * 将当前凭证持久化保存至全局配置文件
   */
  saveToFile(credentials: BilibiliCredentials): void {
    const temporaryFile = path.join(GLOBAL_CONFIG_DIR, `.config-${randomUUID()}.tmp`);
    let descriptor: number | undefined;
    let ownsTemporaryFile = false;
    try {
      fs.mkdirSync(GLOBAL_CONFIG_DIR, { recursive: true, mode: 0o700 });
      descriptor = fs.openSync(temporaryFile, "wx", 0o600);
      ownsTemporaryFile = true;
      fs.writeFileSync(descriptor, JSON.stringify(credentials, null, 2), "utf-8");
      try {
        fs.fchmodSync(descriptor, 0o600);
      } catch {
        // Best effort: Windows ACLs do not map directly to POSIX modes.
      }
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporaryFile, GLOBAL_CONFIG_FILE);
      ownsTemporaryFile = false;
    } catch {
      // Do not expose filesystem paths or serialize the candidate into diagnostics.
      throw new Error("Unable to save Bilibili credentials; existing credentials were preserved");
    } finally {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch { /* Best-effort cleanup. */ }
      }
      if (ownsTemporaryFile) {
        try { fs.unlinkSync(temporaryFile); } catch { /* Preserve the original failure. */ }
      }
    }
  }

  setCredentials(credentials: BilibiliCredentials): void {
    this.pinnedCredentials = credentials;
    this.updateScope(null);
  }

  private resolveCredentials(): CachedCredentials | null {
    const env = this.loadFromEnv();
    if (env) {
      this.active = { source: "env", credentials: env };
    } else if (this.pinnedCredentials) {
      this.active = { source: "memory", credentials: this.pinnedCredentials };
    } else {
      const file = this.loadFromFile();
      this.active = file ? { source: "global_config", credentials: file } : null;
    }
    return this.active;
  }

  private updateScope(credentials: BilibiliCredentials | null): void {
    this.scopedCredentials = credentials;
    const fingerprint = credentials
      ? "acct:" + createHash("sha256")
        .update(JSON.stringify([credentials.dedeuserid, credentials.sessdata]))
        .digest("hex")
        .slice(0, 32)
      : "anon";
    const nextScope: CredentialScope = { fingerprint, revision: this.scope.revision + 1 };
    this.scope = nextScope;
    for (const listener of [...this.scopeListeners]) {
      try {
        listener(nextScope);
      } catch (error) {
        void error;
      }
    }
  }

  getCredentialScope(): CredentialScope {
    this.getCredentials();
    return this.scope;
  }

  getCredentials(): BilibiliCredentials | null {
    const active = this.resolveCredentials();
    let credentials = active?.credentials ?? null;
    if (active && Date.now() > active.credentials.expiresAt) {
      console.warn("Credentials have expired");
      if (active.source === "memory") this.pinnedCredentials = null;
      this.active = null;
      credentials = null;
    }
    if (credentials !== this.scopedCredentials) this.updateScope(credentials);
    return credentials;
  }

  isExpired(): boolean {
    const credentials = this.resolveCredentials()?.credentials;
    return !credentials || Date.now() > credentials.expiresAt;
  }

  isExpiringSoon(): boolean {
    const credentials = this.resolveCredentials()?.credentials;
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    return !credentials || Date.now() > credentials.expiresAt - sevenDays;
  }

  refreshExpiration(): void {
    const credentials = this.resolveCredentials()?.credentials;
    if (credentials) {
      credentials.expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    }
  }

  getCredentialSource(): CredentialSource {
    const source = this.resolveCredentials()?.source;
    if (source === "memory") return this.loadFromFile() ? "global_config" : "none";
    return source ?? "none";
  }

  /**
   * 返回同样存有完整凭证、但被更高优先级来源遮蔽的来源。
   * 用于诊断“重新登录后仍使用旧凭证”这类来源冲突。
   */
  getShadowedSources(): Exclude<CredentialSource, "none">[] {
    const source = this.resolveCredentials()?.source;
    return source === "env" && this.loadFromFile()
      ? ["global_config"]
      : [];
  }

  clearCredentials(): void {
    this.updateScope(null);
    this.active = null;
    this.pinnedCredentials = null;
    this.fileCache = null;
  }

  isLoggedIn(): boolean {
    return this.getCredentials() !== null;
  }

  /**
   * 获取请求头
   */
  getAuthHeaders(candidate?: BilibiliCredentials): Record<string, string> {
    const creds = candidate ?? this.getCredentials();
    if (!creds) {
      return {};
    }

    return {
      Cookie: `SESSDATA=${creds.sessdata}; bili_jct=${creds.bili_jct}; DedeUserID=${creds.dedeuserid}`,
    };
  }
}

export const credentialManager = CredentialManager.getInstance();
