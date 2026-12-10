import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupAuthentication, setupCredentials } from "../src/cli.js";
import { BilibiliAPIError } from "../src/utils/errors.js";
import { credentialManager } from "../src/utils/credentials.js";

const old = { sessdata: "synthetic-old", bili_jct: "synthetic-csrf", dedeuserid: "10001", expiresAt: 4e12 };
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(credentialManager, "getCredentials").mockReturnValue(old);
  vi.spyOn(credentialManager, "getCredentialSource").mockReturnValue("global_config");
  vi.spyOn(credentialManager, "saveToFile").mockImplementation(() => {});
  vi.spyOn(credentialManager, "setCredentials").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

it("reuses online-verified credentials by default without saving", async () => {
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(vi.fn().mockResolvedValue(""), verify)).toBe(true);
  expect(verify).toHaveBeenCalledWith(old, expect.any(AbortSignal));
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});
it("keeps old credentials when validation is unavailable", async () => {
  expect(await setupAuthentication(vi.fn().mockResolvedValue(""), vi.fn().mockRejectedValue(new Error("offline")))).toBe(false);
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});
it("validates the manual candidate before saving and installing", async () => {
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("2").mockResolvedValueOnce("synthetic-new").mockResolvedValueOnce("new-csrf").mockResolvedValueOnce("20002");
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify)).toBe(true);
  expect(verify.mock.calls[1][0].dedeuserid).toBe("20002");
  expect(credentialManager.saveToFile).toHaveBeenCalledOnce();
  expect(credentialManager.setCredentials).toHaveBeenCalledOnce();
});
const manualFields = { sessdata: "Manual-Synthetic", bili_jct: "Manual-Csrf", dedeuserid: "654321" };
const fullPaste = Object.entries(manualFields).map(([name, value]) => name + "=" + value).join("; ");

it("verifies a complete hidden paste without asking for individual fields", async () => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  const ask = vi.fn().mockResolvedValue("2");
  const askSecret = vi.fn().mockResolvedValueOnce(fullPaste);
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify, undefined, askSecret)).toBe(true);
  expect(ask).toHaveBeenCalledOnce();
  expect(askSecret).toHaveBeenCalledOnce();
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(manualFields), expect.any(AbortSignal));
  expect(credentialManager.saveToFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(manualFields));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("F12"));
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(/Manual-Synthetic|Manual-Csrf|654321/);
});

it("reports only field names and accepts a full paste when asked for the first missing field", async () => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  const ask = vi.fn().mockResolvedValue("2");
  const askSecret = vi.fn().mockResolvedValueOnce("SESSDATA=Partial-Synthetic").mockResolvedValueOnce(fullPaste);
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify, undefined, askSecret)).toBe(true);
  expect(askSecret).toHaveBeenCalledTimes(2);
  expect(askSecret).toHaveBeenNthCalledWith(2, expect.stringMatching(/^bili_jct/), expect.any(AbortSignal));
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(manualFields), expect.any(AbortSignal));
  expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/已识别.*SESSDATA.*还缺.*bili_jct、DedeUserID/));
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(/Partial-Synthetic|Manual-Synthetic|Manual-Csrf|654321/);
});

it.each(["rejected", "verification error", "invalid paste", "missing field"])("retries %s in place and saves only the verified replacement", async (failure) => {
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("2").mockResolvedValueOnce("r");
  const first = failure === "invalid paste" ? fullPaste.replace("654321", "Synthetic-Invalid-Id") : fullPaste;
  const askSecret = vi.fn();
  if (failure === "missing field") askSecret.mockResolvedValueOnce("Partial-Synthetic").mockResolvedValueOnce("");
  else askSecret.mockResolvedValueOnce(first);
  askSecret.mockResolvedValueOnce(JSON.stringify(manualFields));
  const verify = vi.fn().mockResolvedValueOnce({ isLogin: true });
  if (failure === "rejected") verify.mockResolvedValueOnce({ isLogin: false });
  if (failure === "verification error") verify.mockRejectedValueOnce(new Error("Raw verification error for Manual-Synthetic"));
  verify.mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify, undefined, askSecret)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask).toHaveBeenNthCalledWith(3, expect.stringContaining("r. 重新粘贴 / q. 改用扫码登录 / Enter. 退出"), expect.any(AbortSignal));
  expect(verify).toHaveBeenCalledTimes(failure === "rejected" || failure === "verification error" ? 3 : 2);
  expect(credentialManager.saveToFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(manualFields));
  expect(credentialManager.setCredentials).toHaveBeenCalledOnce();
  expect(console.error).toHaveBeenCalledOnce();
  expect(JSON.stringify([...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls]))
    .not.toMatch(/Manual-Synthetic|Manual-Csrf|654321|Partial-Synthetic|Synthetic-Invalid-Id|Raw verification error/);
  expect(process.exitCode).toBeUndefined();
});

it("cancels during a hidden paste and releases the SIGINT listener", async () => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  const listenerCount = process.listenerCount("SIGINT");
  const ask = vi.fn().mockResolvedValue("2");
  const askSecret = vi.fn(async () => { process.emit("SIGINT"); return fullPaste; });
  const verify = vi.fn();
  expect(await setupAuthentication(ask, verify, undefined, askSecret)).toBe(false);
  expect(ask).toHaveBeenCalledOnce();
  expect(askSecret).toHaveBeenCalledOnce();
  expect(verify).not.toHaveBeenCalled();
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(130);
  expect(process.listenerCount("SIGINT")).toBe(listenerCount);
});
it("exits at the manual recovery menu without replacing an already verified login", async () => {
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("2").mockResolvedValueOnce("");
  const askSecret = vi.fn().mockResolvedValueOnce(fullPaste);
  const verify = vi.fn().mockResolvedValueOnce({ isLogin: true }).mockResolvedValueOnce({ isLogin: false });
  expect(await setupAuthentication(ask, verify, undefined, askSecret)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask).toHaveBeenNthCalledWith(3, expect.stringContaining("Enter. 退出"), expect.any(AbortSignal));
  expect(verify).toHaveBeenNthCalledWith(1, old, expect.any(AbortSignal));
  expect(verify).toHaveBeenNthCalledWith(2, expect.objectContaining(manualFields), expect.any(AbortSignal));
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
  expect(credentialManager.setCredentials).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
it("does not install a candidate after a late verification response following SIGINT", async () => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("synthetic-new").mockResolvedValueOnce("new-csrf").mockResolvedValueOnce("20002");
  const verify = vi.fn().mockImplementation(async () => { process.emit("SIGINT"); return { isLogin: true }; });
  expect(await setupAuthentication(ask, verify)).toBe(false);
  expect(process.exitCode).toBe(130);
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});

it("retries uncertain validation before offering reuse", async () => {
  const verify = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ isLogin: true });
  expect(await setupAuthentication(vi.fn().mockResolvedValueOnce("r").mockResolvedValueOnce(""), verify)).toBe(true);
  expect(verify).toHaveBeenCalledTimes(2);
});
it("confirmed expired credentials allow choosing manual login", async () => {
  const verify = vi.fn().mockRejectedValueOnce(new BilibiliAPIError("expired", "COOKIE_EXPIRED")).mockResolvedValueOnce({ isLogin: true });
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("New-Synthetic").mockResolvedValueOnce("New-Csrf").mockResolvedValueOnce("20002");
  expect(await setupAuthentication(ask, verify)).toBe(true);
  expect(verify.mock.calls[1][0].sessdata).toBe("New-Synthetic");
});
it("asks before collecting replacement credentials when environment wins", async () => {
  vi.mocked(credentialManager.getCredentialSource).mockReturnValue("env");
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("");
  expect(await setupAuthentication(ask, vi.fn().mockResolvedValue({ isLogin: true }))).toBe(false);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});
it("saves an approved candidate without replacing effective environment credentials", async () => {
  vi.mocked(credentialManager.getCredentialSource).mockReturnValue("env");
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("y").mockResolvedValueOnce("2").mockResolvedValueOnce("new").mockResolvedValueOnce("csrf").mockResolvedValueOnce("20002");
  expect(await setupAuthentication(ask, vi.fn().mockResolvedValue({ isLogin: true }))).toBe(true);
  expect(credentialManager.saveToFile).toHaveBeenCalledOnce();
  expect(credentialManager.setCredentials).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("当前仍使用环境变量"));
});
it.each(["invalid", "save failure"])("preserves old state on %s", async (failure) => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  if (failure === "save failure") vi.mocked(credentialManager.saveToFile).mockImplementation(() => { throw new Error("private path"); });
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("new").mockResolvedValueOnce("csrf").mockResolvedValueOnce("20002").mockResolvedValueOnce("");
  expect(await setupAuthentication(ask, vi.fn().mockResolvedValue({ isLogin: failure !== "invalid" }))).toBe(false);
  expect(process.exitCode).toBe(1);
  expect(credentialManager.setCredentials).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private path");
});
it("cancels during input before another prompt or write", async () => {
  vi.mocked(credentialManager.getCredentials).mockReturnValue(null);
  const ask = vi.fn(async () => { process.emit("SIGINT"); return "partial"; });
  const verify = vi.fn();
  const count = process.listenerCount("SIGINT");
  expect(await setupAuthentication(ask, verify)).toBe(false);
  expect(process.exitCode).toBe(130);
  expect(ask).toHaveBeenCalledOnce();
  expect(verify).not.toHaveBeenCalled();
  expect(process.listenerCount("SIGINT")).toBe(count);
});
it("setup preserves exit 130 and never starts ASR after cancellation", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  const asr = vi.fn();
  const ask = vi.fn();
  try {
    await setupCredentials(async () => { process.exitCode = 130; return false; }, asr, ask);
    expect(process.exitCode).toBe(130);
    expect(asr).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  } finally {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});
