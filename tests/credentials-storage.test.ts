import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const original = {
  sessdata: "synthetic-original-session",
  bili_jct: "synthetic-original-csrf",
  dedeuserid: "10001",
  expiresAt: 4_000_000_000_000,
};
const replacement = { ...original, sessdata: "synthetic-replacement-session", dedeuserid: "20002" };
let home: string;

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BILIBILI_SESSDATA", undefined);
  vi.stubEnv("BILIBILI_BILI_JCT", undefined);
  vi.stubEnv("BILIBILI_DEDEUSERID", undefined);
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bilibili-credential-storage-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
});

describe("global_config hot reload", () => {
  it("changes the non-secret cache scope on reload, set, and clear", async () => {
    const { credentialManager: manager } = await import("../src/utils/credentials.js");
    const anonymous = manager.getCredentialScope();
    expect(anonymous.fingerprint).toBe("anon");
    manager.saveToFile(original);
    const first = manager.getCredentialScope();
    expect(first.fingerprint).toMatch(/^acct:[a-f0-9]{32}$/);
    expect(JSON.stringify(first)).not.toContain(original.sessdata);
    expect(first.revision).toBeGreaterThan(anonymous.revision);
    expect(manager.getCredentialScope()).toBe(first);
    manager.saveToFile(replacement);
    const second = manager.getCredentialScope();
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(second.revision).toBeGreaterThan(first.revision);
    manager.setCredentials(original);
    const pinned = manager.getCredentialScope();
    expect(pinned.fingerprint).toBe(first.fingerprint);
    expect(pinned.revision).toBeGreaterThan(second.revision);
    manager.clearCredentials();
    expect(manager.getCredentialScope().revision).toBeGreaterThan(pinned.revision);
  });

  it("detects creation, consecutive atomic replacements and deletion in one process", async () => {
    const { credentialManager: manager, GLOBAL_CONFIG_FILE } = await import("../src/utils/credentials.js");
    expect(manager.getCredentials()).toBeNull();
    expect(manager.getCredentialSource()).toBe("none");

    manager.saveToFile(original);
    const fixedTime = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(GLOBAL_CONFIG_FILE, fixedTime, fixedTime);
    expect(manager.getCredentialSource()).toBe("global_config");
    expect(manager.getCredentials()).toEqual(original);

    const sameSize = { ...original, dedeuserid: replacement.dedeuserid };
    const previous = fs.statSync(GLOBAL_CONFIG_FILE);
    const staged = `${GLOBAL_CONFIG_FILE}.staged`;
    fs.writeFileSync(staged, JSON.stringify(sameSize, null, 2));
    fs.utimesSync(staged, fixedTime, fixedTime);
    expect(fs.statSync(staged)).toMatchObject({ size: previous.size, mtimeMs: previous.mtimeMs });
    fs.renameSync(staged, GLOBAL_CONFIG_FILE);
    expect(manager.getCredentials()).toEqual(sameSize);

    manager.saveToFile(replacement);
    expect(manager.getCredentials()).toEqual(replacement);
    fs.unlinkSync(GLOBAL_CONFIG_FILE);
    expect(manager.getCredentialSource()).toBe("none");
    expect(manager.getCredentials()).toBeNull();
    expect(manager.getShadowedSources()).toEqual([]);
  });

  it.each([
    ["invalid JSON", '{"sessdata":"synthetic-invalid-session"'],
    ["missing fields", '{"sessdata":"synthetic-invalid-session"}'],
    ["missing expiry", JSON.stringify({ sessdata: original.sessdata, bili_jct: original.bili_jct, dedeuserid: original.dedeuserid })],
    ["invalid field types", JSON.stringify({ ...original, sessdata: 123 })],
    ["blank Cookie field", JSON.stringify({ ...original, sessdata: " " })],
    ["Cookie delimiters", JSON.stringify({ ...original, bili_jct: "synthetic-csrf; injected=value" })],
  ])("fails closed on %s and reloads a subsequent valid save", async (_case, bytes) => {
    const { credentialManager: manager, GLOBAL_CONFIG_FILE } = await import("../src/utils/credentials.js");
    manager.saveToFile(original);
    expect(manager.getCredentials()).toEqual(original);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    fs.writeFileSync(GLOBAL_CONFIG_FILE, bytes);
    expect(manager.getCredentials()).toBeNull();
    expect(manager.getCredentialSource()).toBe("none");
    expect(manager.getAuthHeaders()).toEqual({});
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();

    manager.saveToFile(replacement);
    expect(manager.getCredentials()).toEqual(replacement);
  });

  it("drops cached credentials after a read failure and retries when access returns", async () => {
    const { credentialManager: manager, GLOBAL_CONFIG_FILE } = await import("../src/utils/credentials.js");
    manager.saveToFile(original);
    expect(manager.getCredentials()).toEqual(original);
    manager.saveToFile(replacement);
    const read = fs.readFileSync.bind(fs);
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === GLOBAL_CONFIG_FILE) throw new Error("synthetic read denial");
      return read(file, options);
    });

    expect(manager.getCredentials()).toBeNull();
    expect(manager.getCredentialSource()).toBe("none");
    spy.mockRestore();
    expect(manager.getCredentials()).toEqual(replacement);
  });

  it("always prefers env and restores the explicit pin before falling back to disk", async () => {
    const { credentialManager: manager, GLOBAL_CONFIG_FILE } = await import("../src/utils/credentials.js");
    manager.setCredentials(original);
    vi.stubEnv("BILIBILI_SESSDATA", "synthetic-env-session");
    vi.stubEnv("BILIBILI_BILI_JCT", "synthetic-env-csrf");
    vi.stubEnv("BILIBILI_DEDEUSERID", "30003");
    expect(manager.getCredentials()?.sessdata).toBe("synthetic-env-session");
    expect(manager.getCredentialSource()).toBe("env");
    expect(manager.getShadowedSources()).toEqual([]);

    manager.saveToFile(original);
    expect(manager.getShadowedSources()).toEqual(["global_config"]);
    manager.saveToFile(replacement);
    expect(manager.getCredentials()?.sessdata).toBe("synthetic-env-session");
    fs.writeFileSync(GLOBAL_CONFIG_FILE, "{invalid JSON}");
    expect(manager.getShadowedSources()).toEqual([]);
    expect(manager.getCredentials()?.sessdata).toBe("synthetic-env-session");
    fs.unlinkSync(GLOBAL_CONFIG_FILE);
    expect(manager.getShadowedSources()).toEqual([]);
    manager.saveToFile(replacement);

    vi.stubEnv("BILIBILI_SESSDATA", undefined);
    expect(manager.getCredentials()).toEqual(original);
    expect(manager.getShadowedSources()).toEqual([]);
    manager.clearCredentials();
    expect(manager.getCredentials()).toEqual(replacement);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Only the directory created by this test is eligible for recursive cleanup.
  if (path.dirname(home) !== os.tmpdir() || !path.basename(home).startsWith("bilibili-credential-storage-")) {
    throw new Error("Unexpected test home");
  }
  fs.rmSync(home, { recursive: true, force: true });
});

async function seededStore() {
  const store = await import("../src/utils/credentials.js");
  fs.mkdirSync(store.GLOBAL_CONFIG_DIR, { recursive: true });
  const bytes = JSON.stringify(original, null, 2) + "\n";
  fs.writeFileSync(store.GLOBAL_CONFIG_FILE, bytes);
  store.credentialManager.setCredentials(original);
  return { ...store, bytes };
}

describe("credential file replacement", () => {
  it("saves a full JSON paste after one hidden prompt", async () => {
    const store = await seededStore();
    const { configureCredentials } = await import("../src/cli.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const ask = vi.fn().mockResolvedValueOnce(JSON.stringify(replacement));

    expect(await configureCredentials(ask)).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8"))).toMatchObject({
      sessdata: replacement.sessdata,
      bili_jct: replacement.bili_jct,
      dedeuserid: replacement.dedeuserid,
    });
    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain("凭证配置成功");
    expect(output).not.toMatch(/synthetic-replacement-session|synthetic-original-csrf|20002/);
  });

  it.each(["multiline cURL", "multiline Cookie", "bracketed", "oversized", "Ctrl+C", "SIGINT"])("keeps input hidden through the terminal prompt during %s", async (outcome) => {
    const store = await seededStore();
    const { configureCredentials } = await import("../src/cli.js");
    const input = new PassThrough();
    const setRawMode = vi.fn();
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", { configurable: true, value: Object.assign(input, { isTTY: true, setRawMode }) });
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitCode = process.exitCode;
    const signalListeners = process.listenerCount("SIGINT");

    try {
      const result = configureCredentials();
      await vi.waitFor(() => expect(setRawMode).toHaveBeenCalledWith(true));
      if (outcome === "multiline Cookie") {
        input.write("SESSDATA=" + replacement.sessdata + "\nbili_jct=" + replacement.bili_jct +
          "\nDedeUserID=" + replacement.dedeuserid + "\n");
        expect(setRawMode.mock.calls).toEqual([[true]]);
        input.write("buvid3=synthetic-late-cookie\n\n");
      } else {
        if (outcome === "bracketed") {
          input.write("\x1b[20");
          input.write("0~");
        }
        input.write("curl 'https://example.invalid/' \\\r\n");
        input.write("-H 'Cookie: SESSDATA=" + replacement.sessdata + "; bili_jct=" + replacement.bili_jct +
          "; DedeUserID=" + replacement.dedeuserid + "' \\\r\n");
      }
      expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
      if (outcome === "multiline cURL") input.write("-H 'accept: */*'\r\n");
      if (outcome === "bracketed") {
        input.write("-H 'accept: */*'\x1b[2");
        expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
        input.write("01~");
      }
      if (outcome === "oversized") {
        input.write("密".repeat(22_000));
        expect(setRawMode.mock.calls).toEqual([[true]]);
        input.write("\r");
      }
      if (outcome === "Ctrl+C") input.write("-H 'accept: */*'\x03\r\n");
      if (outcome === "SIGINT") process.emit("SIGINT");

      const saved = outcome === "multiline cURL" || outcome === "multiline Cookie" || outcome === "bracketed";
      expect(await result).toBe(saved);
      expect(setRawMode.mock.calls).toEqual([[true], [false]]);
      expect(process.listenerCount("SIGINT")).toBe(signalListeners);
      const output = JSON.stringify([...write.mock.calls, ...log.mock.calls, ...error.mock.calls]);
      expect(output).toContain("粘贴");
      expect(output).not.toMatch(/synthetic-replacement-session|synthetic-original-csrf|synthetic-late-cookie|20002|密{4}/);
      if (saved) {
        expect(JSON.parse(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8"))).toMatchObject({
          sessdata: replacement.sessdata, bili_jct: replacement.bili_jct, dedeuserid: replacement.dedeuserid,
        });
      } else {
        if (outcome === "oversized") expect(error).toHaveBeenCalledWith(expect.stringContaining("超过 64 KiB"));
        expect(process.exitCode).toBe(outcome === "oversized" ? 1 : 130);
        expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
      }
    } finally {
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      input.destroy();
      write.mockRestore();
      process.exitCode = exitCode;
    }
  });

  it("fills only the missing field after an unframed partial paste ends on a blank line", async () => {
    const store = await seededStore();
    const { configureCredentials } = await import("../src/cli.js");
    const input = new PassThrough();
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = configureCredentials();
      input.write("Cookie: SESSDATA=" + replacement.sessdata + "; DedeUserID=" + replacement.dedeuserid + "\r");
      expect(write).not.toHaveBeenCalledWith(expect.stringMatching(/^bili_jct/));
      input.write("\n\r\n");
      await vi.waitFor(() => expect(write).toHaveBeenCalledWith(expect.stringMatching(/^bili_jct/)));
      input.write(replacement.bili_jct + "\r");
      expect(await result).toBe(true);
      expect(JSON.parse(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8"))).toMatchObject({
        sessdata: replacement.sessdata, bili_jct: replacement.bili_jct, dedeuserid: replacement.dedeuserid,
      });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/已识别.*SESSDATA、DedeUserID.*还缺.*bili_jct/));
      expect(JSON.stringify([...write.mock.calls, ...log.mock.calls, ...error.mock.calls]))
        .not.toMatch(/synthetic-replacement-session|synthetic-original-csrf|20002/);
    } finally {
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      input.destroy();
      write.mockRestore();
    }
  });

  it("keeps the effective login when direct config cannot save", async () => {
    const store = await seededStore();
    const { configureCredentials } = await import("../src/cli.js");
    const exitCode = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("synthetic exit"); });
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("synthetic denied"); });
    const ask = vi.fn<(question: string) => Promise<string>>()
      .mockResolvedValueOnce(replacement.sessdata)
      .mockResolvedValueOnce(replacement.bili_jct)
      .mockResolvedValueOnce(replacement.dedeuserid);
    try {
      await expect(configureCredentials(ask)).rejects.toThrow("synthetic exit");
      expect(exit).toHaveBeenCalledWith(1);
      expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
      expect(store.credentialManager.getCredentials()).toEqual(original);
      const output = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
      expect(output).not.toContain("凭证配置成功");
      expect(output).not.toContain(replacement.sessdata);
      expect(output).not.toContain(replacement.bili_jct);
    } finally {
      process.exitCode = exitCode;
    }
  }, 15000);

  it("replaces an existing file successfully without changing manager state implicitly", async () => {
    const store = await seededStore();
    store.credentialManager.saveToFile(replacement);
    expect(JSON.parse(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8"))).toEqual(replacement);
    expect(store.credentialManager.getCredentials()).toEqual(original);
    expect(fs.readdirSync(store.GLOBAL_CONFIG_DIR)).toEqual(["config.json"]);
  });

  it("preserves old bytes and state after a partial write failure", async () => {
    const store = await seededStore();
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementation((file) => {
      write(file, "partial");
      throw new Error("synthetic disk full");
    });

    expect(() => store.credentialManager.saveToFile(replacement)).toThrow();
    expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
    expect(store.credentialManager.getCredentials()).toEqual(original);
    expect(fs.readdirSync(store.GLOBAL_CONFIG_DIR)).toEqual(["config.json"]);
  });

  it("preserves old bytes on Windows-style rename failure and removes only its own temporary file", async () => {
    const store = await seededStore();
    const unrelated = path.join(store.GLOBAL_CONFIG_DIR, "unrelated.tmp");
    fs.writeFileSync(unrelated, "keep");
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("synthetic replacement denied"), { code: "EPERM" });
    });

    expect(() => store.credentialManager.saveToFile(replacement)).toThrow();
    expect(fs.readFileSync(store.GLOBAL_CONFIG_FILE, "utf8")).toBe(store.bytes);
    expect(store.credentialManager.getCredentials()).toEqual(original);
    expect(fs.readdirSync(store.GLOBAL_CONFIG_DIR).sort()).toEqual(["config.json", "unrelated.tmp"]);
  });
});
