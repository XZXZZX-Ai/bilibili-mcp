import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCli, setupCredentials } from "../src/cli.js";
import { deriveAsrPaths, readAsrState, type AsrState } from "../src/asr/state.js";
import { runAsrInstallation, runAsrPreflight } from "../src/asr/installer.js";
import { saveSelection } from "../src/asr/selection.js";
import { credentialManager } from "../src/utils/credentials.js";

const { createInterface } = vi.hoisted(() => ({ createInterface: vi.fn() }));

vi.mock("../src/asr/state.js", async (original) => ({
  ...await original<typeof import("../src/asr/state.js")>(),
  readAsrState: vi.fn(),
}));
vi.mock("../src/asr/selection.js", async (original) => ({
  ...await original<typeof import("../src/asr/selection.js")>(),
  readSelection: vi.fn(),
  saveSelection: vi.fn(),
}));
vi.mock("../src/asr/installer.js", async (original) => ({
  ...await original<typeof import("../src/asr/installer.js")>(),
  runAsrInstallation: vi.fn(),
  runAsrPreflight: vi.fn(),
}));
vi.mock("readline", () => ({ createInterface }));

const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const exitCode = process.exitCode;
beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(credentialManager, "getCredentialSource").mockReturnValue("none");
  vi.spyOn(credentialManager, "getCredentials").mockReturnValue(null);
  vi.mocked(readAsrState).mockReturnValue({
    kind: "ready", modelKey: "small", version: 2,
    executionProfile: { device: "cpu", computeType: "int8" },
    deviceReadiness: "ready", migrationStatus: "completed",
    failureCategory: "cuda_runtime_missing",
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  process.exitCode = exitCode;
});

it("shows the installed CPU fallback and reuses it on Enter without installation", async () => {
  const ask = vi.fn(async () => "");
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => true, install, ask);
  expect(ask).toHaveBeenCalledExactlyOnceWith("是否重新配置 ASR？[y/N] ");
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("small / cpu / int8"));
  expect(console.log).toHaveBeenCalledWith("继续使用现有 ASR，无需重新安装。");
  expect(install).not.toHaveBeenCalled();
});

it("shows an installed CUDA profile and keeps it on No", async () => {
  vi.mocked(readAsrState).mockReturnValue({
    kind: "ready", modelKey: "base", executionProfile: { device: "cuda", computeType: "float16" },
    deviceReadiness: "ready", migrationStatus: "completed",
  });
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => true, install, async () => "n");
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("base / cuda / float16"));
  expect(install).not.toHaveBeenCalled();
});

it.each(["small", "tiny"])("allows explicit reconfiguration to %s", async (model) => {
  const ask = vi.fn().mockResolvedValueOnce("y").mockResolvedValueOnce(model);
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => true, install, ask, { asrDevice: "cpu" });
  expect(ask).toHaveBeenNthCalledWith(1, "是否重新配置 ASR？[y/N] ");
  expect(ask).toHaveBeenCalledTimes(2);
  expect(install).toHaveBeenCalledExactlyOnceWith(model, "cpu");
});

it.each<AsrState>([
  { kind: "incomplete" },
  { kind: "ready", version: 1, modelKey: "small" },
  { kind: "ready", modelKey: "small", deviceReadiness: "migration_pending", migrationStatus: "pending" },
])("offers repair for unready installation %j without claiming reuse", async (state) => {
  vi.mocked(readAsrState).mockReturnValue(state);
  const ask = vi.fn(async () => "");
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => true, install, ask);
  expect(ask).toHaveBeenCalledExactlyOnceWith("是否修复或重新验证 ASR？[y/N] ");
  expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("ASR 已安装并就绪"));
  expect(install).not.toHaveBeenCalled();
});

it("offers first-time installation when absent", async () => {
  vi.mocked(readAsrState).mockReturnValue({ kind: "not_installed" });
  const ask = vi.fn().mockResolvedValueOnce("y").mockResolvedValueOnce("");
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => true, install, ask);
  expect(ask).toHaveBeenNthCalledWith(1, "是否现在安装？[y/N] ");
  expect(ask).toHaveBeenCalledTimes(2);
  expect(install).toHaveBeenCalledExactlyOnceWith("small", "auto");
});

it("setup --asr accepts an explicit CUDA preference without another prompt", async () => {
  const ask = vi.fn(async () => "tiny");
  const install = vi.fn(async () => ({ success: true }));

  await setupCredentials(undefined, install, ask, { asr: true, asrDevice: "cuda" });

  expect(ask).toHaveBeenCalledExactlyOnceWith("> ");
  expect(install).toHaveBeenCalledExactlyOnceWith("tiny", "cuda");
});

it("stops interactive setup --asr at a failed preflight", async () => {
  const question = vi.fn((_question: string, answer: (text: string) => void) => answer("tiny"));
  const terminal = { once: vi.fn(), close: vi.fn(), question };
  createInterface.mockReturnValue(terminal);
  vi.mocked(runAsrPreflight).mockResolvedValue({
    ok: false, reason: "ASR 磁盘空间不足。", suggestion: "请释放目标磁盘空间。",
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  await createCli().parseAsync(["setup", "--asr", "--asr-device", "cpu"], { from: "user" });

  expect(question).toHaveBeenCalledExactlyOnceWith("> ", expect.any(Function));
  expect(runAsrPreflight).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelKey: "tiny" }));
  expect(runAsrInstallation).not.toHaveBeenCalled();
  expect(credentialManager.getCredentials).not.toHaveBeenCalled();
  expect(error.mock.calls.flat().join("\n")).toContain("ASR 磁盘空间不足。 请释放目标磁盘空间。");
  expect(process.exitCode).toBe(1);
});

it("requires a TTY for interactive setup --asr", async () => {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  await createCli().parseAsync(["setup", "--asr"], { from: "user" });

  expect(error.mock.calls.flat().join("\n")).toContain("TTY");
  expect(process.exitCode).toBe(1);
  expect(createInterface).not.toHaveBeenCalled();
  expect(runAsrPreflight).not.toHaveBeenCalled();
  expect(runAsrInstallation).not.toHaveBeenCalled();
  expect(credentialManager.getCredentials).not.toHaveBeenCalled();
});

it("runs non-interactive setup --asr without TTY or credentials", async () => {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
  vi.mocked(runAsrInstallation).mockResolvedValue({ success: true, asrPaths: deriveAsrPaths("synthetic") });

  await createCli().parseAsync(["setup", "--asr", "--non-interactive", "--asr-model", "base", "--asr-device", "cuda"], { from: "user" });

  expect(runAsrInstallation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelKey: "base", devicePreference: "cuda" }));
  expect(saveSelection).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(createInterface).not.toHaveBeenCalled();
  expect(credentialManager.getCredentialSource).not.toHaveBeenCalled();
  expect(credentialManager.getCredentials).not.toHaveBeenCalled();
});

it("requires an explicit model for non-interactive ASR-only setup", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  await createCli().parseAsync(["setup", "--asr", "--non-interactive"], { from: "user" });

  expect(error.mock.calls.flat().join("\n")).toContain("--asr-model");
  expect(process.exitCode).toBe(1);
  expect(runAsrInstallation).not.toHaveBeenCalled();
});

it("does not read ASR or prompt after failed login", async () => {
  vi.mocked(readAsrState).mockClear();
  const ask = vi.fn();
  const install = vi.fn(async () => ({ success: true }));
  await setupCredentials(async () => false, install, ask);
  expect(readAsrState).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

it.each<AsrState>([
  { kind: "not_installed" },
  { kind: "incomplete" },
  { kind: "ready", modelKey: "base", executionProfile: { device: "cpu", computeType: "int8" },
    deviceReadiness: "ready", migrationStatus: "completed" },
])("setup --asr prompts only for the model with state %j", async (state) => {
  vi.mocked(readAsrState).mockReturnValue(state);
  const configure = vi.fn(async () => true);
  const ask = vi.fn(async () => "");
  const install = vi.fn(async () => ({ success: true }));

  await setupCredentials(configure, install, ask, { asr: true });

  expect(configure).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledExactlyOnceWith("> ");
  expect(install).toHaveBeenCalledExactlyOnceWith("small", "auto");
});

it.skipIf(process.platform !== "win32" || process.arch !== "x64")("offers verified Mandarin explicitly and preserves the requested device", async () => {
  vi.mocked(readAsrState).mockReturnValue({ kind: "not_installed" });
  for (const asrDevice of [undefined, "cuda"] as const) {
    const install = vi.fn(async () => ({ success: true }));
    const ask = vi.fn().mockResolvedValueOnce("zh").mockResolvedValue("q");
    await setupCredentials(undefined, install, ask, { asr: true, asrDevice });
    expect(install).toHaveBeenCalledExactlyOnceWith("small", asrDevice ?? "cpu", false, "mandarin");
  }
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("独立 Python"));
});
