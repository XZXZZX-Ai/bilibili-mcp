import "./fixtures/setup-asr.js";
import { readFile, stat } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setupAuthentication, setupCredentials } from "../src/cli.js";
import { loginWithQr, QrLoginError } from "../src/bilibili/qr-login.js";
import { credentialManager } from "../src/utils/credentials.js";
import { readAsrState } from "../src/asr/state.js";

vi.mock("../src/asr/state.js", async (original) => ({
  ...await original<typeof import("../src/asr/state.js")>(),
  readAsrState: vi.fn(() => ({ kind: "not_installed" })),
}));

const candidate = { sessdata: "synthetic-qr", bili_jct: "synthetic-csrf", dedeuserid: "20002", expiresAt: 4e12 };
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(credentialManager, "getCredentials").mockReturnValue(null);
  vi.spyOn(credentialManager, "getCredentialSource").mockReturnValue("none");
  vi.spyOn(credentialManager, "saveToFile").mockImplementation(() => {});
  vi.spyOn(credentialManager, "setCredentials").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); process.exitCode = undefined; });

it("bypasses QR and credential storage in ASR-only setup", async () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  onTestFinished(() => {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  });
  const qr = vi.fn(async () => candidate);
  const verify = vi.fn(async () => ({ isLogin: true }));
  const ask = vi.fn(async () => "tiny");
  const install = vi.fn(async () => ({ success: true }));

  await setupCredentials(() => setupAuthentication(ask, verify, qr), install, ask, { asr: true });

  expect(readAsrState).toHaveBeenCalled();
  expect(ask).toHaveBeenCalledExactlyOnceWith("> ");
  expect(install).toHaveBeenCalledExactlyOnceWith("tiny", "auto");
  expect(qr).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});

it("defaults to QR, verifies that exact candidate, then saves", async () => {
  const acquire = vi.fn().mockResolvedValue(candidate);
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(vi.fn().mockResolvedValue(""), verify, acquire)).toBe(true);
  expect(acquire).toHaveBeenCalledOnce();
  expect(verify).toHaveBeenCalledWith(candidate, expect.any(AbortSignal));
  expect(credentialManager.saveToFile).toHaveBeenCalledWith(candidate);
});
it("only regenerates an expired QR after an explicit retry", async () => {
  const acquire = vi.fn().mockRejectedValueOnce(new QrLoginError("expired")).mockResolvedValueOnce(candidate);
  const ask = vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce("r");
  expect(await setupAuthentication(ask, vi.fn().mockResolvedValue({ isLogin: true }), acquire)).toBe(true);
  expect(acquire).toHaveBeenCalledTimes(2);
});
it("falls back to manual after a QR failure without another QR attempt", async () => {
  const acquire = vi.fn().mockRejectedValue(new QrLoginError("network"));
  const ask = vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce("m").mockResolvedValueOnce("synthetic-manual").mockResolvedValueOnce("manual-csrf").mockResolvedValueOnce("30003");
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify, acquire)).toBe(true);
  expect(acquire).toHaveBeenCalledOnce();
  expect(verify.mock.calls[0][0].sessdata).toBe("synthetic-manual");
});
it("switches from a rejected manual paste back to QR and saves only the QR candidate", async () => {
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("q");
  const askSecret = vi.fn().mockResolvedValueOnce("Cookie: SESSDATA=synthetic-manual; bili_jct=manual-csrf; DedeUserID=30003");
  const verify = vi.fn().mockResolvedValueOnce({ isLogin: false }).mockResolvedValueOnce({ isLogin: true });
  const acquire = vi.fn().mockResolvedValue(candidate);

  expect(await setupAuthentication(ask, verify, acquire, askSecret)).toBe(true);
  expect(askSecret).toHaveBeenCalledOnce();
  expect(ask).toHaveBeenNthCalledWith(2, expect.stringContaining("q. 改用扫码登录"), expect.any(AbortSignal));
  expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(verify).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenNthCalledWith(2, candidate, expect.any(AbortSignal));
  expect(credentialManager.saveToFile).toHaveBeenCalledExactlyOnceWith(candidate);
  expect(JSON.stringify([...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls]))
    .not.toMatch(/synthetic-manual|manual-csrf|30003|synthetic-qr|20002/);
});
it("does not save or enter recovery after cancellation while acquiring", async () => {
  const acquire = vi.fn(async () => { process.emit("SIGINT"); return candidate; });
  const ask = vi.fn().mockResolvedValue("");
  const verify = vi.fn();
  expect(await setupAuthentication(ask, verify, acquire)).toBe(false);
  expect(process.exitCode).toBe(130);
  expect(ask).toHaveBeenCalledOnce();
  expect(verify).not.toHaveBeenCalled();
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});

it.each(["expired", "network", "protocol", "terminal"] as const)("exits %s recovery without saving or retrying automatically", async (kind) => {
  const acquire = vi.fn().mockRejectedValue(new QrLoginError(kind));
  expect(await setupAuthentication(vi.fn().mockResolvedValue(""), vi.fn(), acquire)).toBe(false);
  expect(acquire).toHaveBeenCalledOnce();
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});

it.each(["verification", "save"])("keeps old state and redacts %s failures", async (failure) => {
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  if (failure === "verification") verify.mockRejectedValue(new Error("synthetic-sensitive-failure"));
  else vi.mocked(credentialManager.saveToFile).mockImplementation(() => { throw new Error("synthetic-sensitive-failure"); });
  expect(await setupAuthentication(vi.fn().mockResolvedValue(""), verify, vi.fn().mockResolvedValue(candidate))).toBe(false);
  expect(credentialManager.setCredentials).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("synthetic-sensitive-failure");
});

it("preserves environment precedence while verifying the QR candidate independently", async () => {
  const existing = { ...candidate, dedeuserid: "10001" };
  vi.mocked(credentialManager.getCredentials).mockReturnValue(existing);
  vi.mocked(credentialManager.getCredentialSource).mockReturnValue("env");
  const ask = vi.fn().mockResolvedValueOnce("2").mockResolvedValueOnce("y").mockResolvedValueOnce("");
  const verify = vi.fn().mockResolvedValue({ isLogin: true });
  expect(await setupAuthentication(ask, verify, vi.fn().mockResolvedValue(candidate))).toBe(true);
  expect(verify.mock.calls.map(call => call[0])).toEqual([existing, candidate]);
  expect(credentialManager.setCredentials).not.toHaveBeenCalled();
});

it("cancels during QR candidate validation without saving or further prompts", async () => {
  const verify = vi.fn(async () => { process.emit("SIGINT"); return { isLogin: true }; });
  const ask = vi.fn().mockResolvedValue("");
  expect(await setupAuthentication(ask, verify, vi.fn().mockResolvedValue(candidate))).toBe(false);
  expect(process.exitCode).toBe(130);
  expect(ask).toHaveBeenCalledOnce();
  expect(credentialManager.saveToFile).not.toHaveBeenCalled();
});

it("cancels at the recovery prompt and releases the SIGINT listener", async () => {
  const count = process.listenerCount("SIGINT");
  const ask = vi.fn().mockResolvedValueOnce("").mockImplementationOnce(async () => { process.emit("SIGINT"); return "r"; });
  const acquire = vi.fn().mockRejectedValue(new QrLoginError("expired"));
  expect(await setupAuthentication(ask, vi.fn(), acquire)).toBe(false);
  expect(process.exitCode).toBe(130);
  expect(acquire).toHaveBeenCalledOnce();
  expect(process.listenerCount("SIGINT")).toBe(count);
});

it.each([
  { outcome: "success", clock: 0 },
  { outcome: "mismatch", clock: 60_000 },
  { outcome: "cancel", clock: 120_000 },
  { outcome: "scan-cancel", clock: 180_000 },
])("integrates narrow-TTY QR preview with setup and ASR gating: $outcome", async ({ outcome, clock }) => {
  vi.useFakeTimers({ now: clock });
  for (const stream of [process.stdin, process.stdout]) {
    const tty = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
    onTestFinished(() => {
      if (tty) Object.defineProperty(stream, "isTTY", tty);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
  const output = { isTTY: true, columns: 20, rows: 60, write: vi.fn() };
  const openBrowser = vi.fn<(path: string) => void>();
  const fetch = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/generate")) {
      expect(new Headers(options?.headers).has("Cookie")).toBe(false);
      return new Response(JSON.stringify({ code: 0, data: { url: "https://account.bilibili.com/h5/account-h5/auth/scan-web?auth_code=synthetic", qrcode_key: "synthetic-key" } }));
    }
    if (url.includes("/poll?")) {
      const headers = new Headers();
      for (const value of ["SESSDATA=synthetic-qr", "bili_jct=synthetic-csrf", "DedeUserID=20002"]) headers.append("Set-Cookie", value + "; Max-Age=3600");
      return new Response(JSON.stringify({ code: 0, data: { code: 0 } }), { headers });
    }
    expect(url).toContain("/x/web-interface/nav");
    expect(new Headers(options?.headers).get("Cookie")).toContain("SESSDATA=synthetic-qr");
    if (outcome === "cancel") process.emit("SIGINT");
    return new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: outcome === "mismatch" ? 10001 : 20002 } }));
  });
  vi.stubGlobal("fetch", fetch);
  const ask = vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce(outcome === "success" ? "y" : "").mockResolvedValue("");
  const asr = vi.fn(async () => ({ success: true }));
  const acquire = (signal?: AbortSignal) => loginWithQr(signal, { input, output, openBrowser });
  const result = setupCredentials(() => setupAuthentication(ask, undefined, acquire), asr, ask);
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  const [[path]] = openBrowser.mock.calls;
  expect(await readFile(path, "utf8")).toContain("<svg");
  expect(input.setRawMode).toHaveBeenCalledExactlyOnceWith(true);
  expect(output.write).not.toHaveBeenCalled();
  if (outcome === "scan-cancel") input.write(Buffer.from([3]));
  else await vi.advanceTimersByTimeAsync(5000);
  await result;
  expect(fetch).toHaveBeenCalledTimes(outcome === "scan-cancel" ? 1 : 3);
  if (outcome === "success") {
    expect(credentialManager.saveToFile).toHaveBeenCalledWith(expect.objectContaining({ sessdata: "synthetic-qr", dedeuserid: "20002" }));
    expect(asr).toHaveBeenCalledWith("small", "auto");
  } else {
    expect(credentialManager.saveToFile).not.toHaveBeenCalled();
    expect(asr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(outcome === "mismatch" ? 1 : 130);
  }
  if (outcome === "scan-cancel") expect(ask).toHaveBeenCalledOnce();
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(input.listenerCount("data")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
