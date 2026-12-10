import { ChildProcess, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginWithQr as acquireQr, QrLoginError } from "../src/bilibili/qr-login.js";

vi.mock(import("node:child_process"), async (importOriginal) => ({
  ...await importOriginal(),
  spawn: vi.fn(),
}));

const qrUrl = "https://account.bilibili.com/h5/account-h5/auth/scan-web?auth_code=synthetic-challenge";
const json = (data: unknown, headers?: Headers) => new Response(JSON.stringify({ code: 0, data }), { headers });
const generate = () => json({ url: qrUrl, qrcode_key: "synthetic-key" });
const cookies = () => {
  const headers = new Headers();
  for (const value of ["SESSDATA=synthetic-session", "bili_jct=synthetic-csrf", "DedeUserID=20002"])
    headers.append("set-cookie", value + "; Max-Age=3600; Secure; HttpOnly");
  return headers;
};
const original = [
  [process.stdout, "isTTY"], [process.stdout, "columns"], [process.stdout, "rows"],
] as const;
const descriptors = original.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));

function qrInput(isRaw = false) {
  return Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw,
    setRawMode: vi.fn(),
  });
}

function loginWithQr(signal?: AbortSignal, options?: Parameters<typeof acquireQr>[1]) {
  return acquireQr(signal, { input: qrInput(), ...options });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(spawn).mockReset();
  original.forEach(([target, key]) => Object.defineProperty(target, key, { configurable: true, value: key === "columns" ? 120 : key === "rows" ? 60 : true }));
  vi.stubEnv("WT_SESSION", "synthetic-terminal");
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers();
  original.forEach(([target, key], i) => {
    const descriptor = descriptors[i];
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
});

function stubPlatform(value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value });
  afterEach(() => Object.defineProperty(process, "platform", descriptor));
}

it("renders without block glyphs in a legacy Windows console", async () => {
  stubPlatform("win32");
  vi.stubEnv("WT_SESSION", "");
  vi.stubEnv("TERM_PROGRAM", "");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies())));
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(3000); await result;
  const output = String(vi.mocked(process.stdout.write).mock.calls[0][0]);
  expect(output).not.toMatch(/[█▀▄]/);
  expect(output).toContain("\x1b[40m");
  const lines = output.trimEnd().split("\n");
  expect(lines.length).toBeGreaterThan(8);
  for (const line of lines) {
    expect(line).toMatch(/^(\x1b\[(40|47)m {2})+\x1b\[0m$/); // Color cells only; no glyph dependence.
    const cells = line.match(/\x1b\[(40|47)m/g)!;
    expect(cells.slice(0, 4)).toEqual(["\x1b[47m", "\x1b[47m", "\x1b[47m", "\x1b[47m"]); // Four-module quiet zone.
    expect(cells.slice(-4)).toEqual(["\x1b[47m", "\x1b[47m", "\x1b[47m", "\x1b[47m"]);
  }
  expect(lines[0]).not.toContain("\x1b[40m");
  expect(lines[lines.length - 1]).not.toContain("\x1b[40m");
});

it("uses browser preview in a legacy Windows console too short for color-cell rendering", async () => {
  stubPlatform("win32");
  vi.stubEnv("WT_SESSION", "");
  vi.stubEnv("TERM_PROGRAM", "");
  const output = { isTTY: true, columns: 120, rows: 40, write: vi.fn() };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies())));
  const openBrowser = vi.fn<(path: string) => void>();
  const result = loginWithQr(undefined, { output, openBrowser });
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toMatchObject({ dedeuserid: "20002" });
  expect(process.stdout.write).not.toHaveBeenCalled();
  expect(output.write).not.toHaveBeenCalled();
  await expect(stat(openBrowser.mock.calls[0][0])).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps half-block rendering in a modern Windows terminal", async () => {
  stubPlatform("win32"); // WT_SESSION is stubbed by beforeEach.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies())));
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(3000); await result;
  const output = String(vi.mocked(process.stdout.write).mock.calls[0][0]);
  expect(output).toContain("\x1b[30;47m");
  expect(output).toMatch(/[█▀▄]/);
});

it("opens the same private inline SVG from b and B without regenerating the challenge", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const input = qrInput();
  input.pause();
  const openBrowser = vi.fn<(path: string) => void>();

  const result = loginWithQr(undefined, { input, openBrowser });
  await vi.advanceTimersByTimeAsync(0);
  expect(console.log).toHaveBeenCalledWith("按 b 在浏览器中打开高清二维码，Ctrl+C 取消");
  expect(process.stdout.write).toHaveBeenCalledOnce();
  expect(input.setRawMode).toHaveBeenCalledExactlyOnceWith(true);
  expect(openBrowser).not.toHaveBeenCalled();
  input.write("b");
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  const [[path]] = openBrowser.mock.calls;
  const html = await readFile(path, "utf8");
  expect(dirname(path)).toBe(tmpdir());
  expect(basename(path)).toMatch(/^bilibili-mcp-qr-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.html$/);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">`);
  expect(html).toMatch(/<svg\b[\s\S]*<path d="M[^"]+?"[\s\S]*<\/svg>/);
  expect(html).not.toMatch(/<script\b|(?:https?:)?\/\/|\b(?:src|href)\s*=|auth_code|synthetic/i);
  expect(html).not.toContain(qrUrl);

  input.write("B");
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2));
  expect(openBrowser.mock.calls).toEqual([[path], [path]]);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toMatchObject({ dedeuserid: "20002" });
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/x/passport-login/web/qrcode/generate", "/x/passport-login/web/qrcode/poll",
  ]);
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(input.listenerCount("data")).toBe(0);
  expect(input.isPaused()).toBe(true);
});

it("renders locally and polls no sooner than 3 seconds, returning only candidate fields", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0, refresh_token: "synthetic-discard" }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(2999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ sessdata: "synthetic-session", bili_jct: "synthetic-csrf", dedeuserid: "20002", expiresAt: Date.now() + 3600000 });
  expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: "error", credentials: "omit" });
  const output = JSON.stringify(vi.mocked(process.stdout.write).mock.calls) + JSON.stringify(vi.mocked(console.log).mock.calls);
  expect(output).not.toContain("synthetic");
  expect(output).toContain("B站 App");
  expect(vi.getTimerCount()).toBe(0);
});
it("rejects unexpected QR hosts without polling or rendering", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ url: "https://evil.example/", qrcode_key: "synthetic-key" })));
  await expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  expect(process.stdout.write).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("refuses redirected stdout before acquiring any challenge", async () => {
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  await expect(loginWithQr()).rejects.toMatchObject({ kind: "terminal" });
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses redirected stdin before acquiring any challenge", async () => {
  const fetch = vi.fn();
  const openBrowser = vi.fn();
  const input = Object.assign(qrInput(), { isTTY: false });
  vi.stubGlobal("fetch", fetch);
  await expect(loginWithQr(undefined, { input, openBrowser })).rejects.toMatchObject({ kind: "terminal" });
  expect(fetch).not.toHaveBeenCalled();
  expect(openBrowser).not.toHaveBeenCalled();
  expect(input.setRawMode).not.toHaveBeenCalled();
});
it("cancels the polling delay and leaves no requests or timers", async () => {
  const fetch = vi.fn().mockResolvedValue(generate()); vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  const result = loginWithQr(controller.signal);
  const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await assertion;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("shows unscanned then awaiting-confirmation progress and never overlaps polls", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate())
    .mockResolvedValueOnce(json({ code: 86101 }))
    .mockResolvedValueOnce(json({ code: 86090 }))
    .mockResolvedValueOnce(json({ code: 0 }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(8999);
  expect(fetch).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).dedeuserid).toBe("20002");
  expect(console.log).toHaveBeenCalledWith("等待使用 B站 App 扫码...");
  expect(console.log).toHaveBeenCalledWith("已扫码，请在手机 B站 App 确认登录。");
});

it.each([86038, 12345, "0", null])("rejects unsuccessful/unknown nested status %s", async (code) => {
  const fetch = vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: code === 86038 ? "expired" : "protocol" });
  await vi.advanceTimersByTimeAsync(3000);
  await assertion;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops at the 180-second local deadline without automatic regeneration", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate()).mockImplementation(async () => json({ code: 86101 }));
  vi.stubGlobal("fetch", fetch);
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: "expired" });
  await vi.advanceTimersByTimeAsync(180000);
  await assertion;
  expect(fetch).toHaveBeenCalledTimes(60); // Generate plus 59 sequential polls.
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["generate", "poll"])("times out an in-flight %s request after 15 seconds", async (stage) => {
  let requestSignal: AbortSignal | undefined;
  const hanging = (_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
    requestSignal = options.signal!;
    requestSignal.addEventListener("abort", () => reject(new Error("synthetic-private-request")), { once: true });
  });
  const fetch = vi.fn();
  if (stage === "poll") fetch.mockResolvedValueOnce(generate());
  fetch.mockImplementation(hanging); vi.stubGlobal("fetch", fetch);
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: "network" });
  await vi.advanceTimersByTimeAsync(stage === "poll" ? 18000 : 15000);
  await assertion;
  expect(requestSignal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["generate", "poll"])("aborts active %s requests and rejects late responses", async (stage) => {
  let resolve: (response: Response) => void = () => {};
  let requestSignal: AbortSignal | undefined;
  const fetch = vi.fn();
  if (stage === "poll") fetch.mockResolvedValueOnce(generate());
  fetch.mockImplementation((_url: string, options: RequestInit) => new Promise<Response>(done => { resolve = done; requestSignal = options.signal!; }));
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  const assertion = expect(loginWithQr(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(stage === "poll" ? 3000 : 0);
  controller.abort();
  expect(requestSignal?.aborted).toBe(true);
  resolve(stage === "poll" ? json({ code: 0 }, cookies()) : generate());
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "http://account.bilibili.com/h5/account-h5/auth/scan-web",
  "https://user@account.bilibili.com/h5/account-h5/auth/scan-web",
  "https://account.bilibili.com:444/h5/account-h5/auth/scan-web",
  "https://account.bilibili.com/other",
  "https://account.bilibili.com/h5/account-h5/auth/scan-web#fragment",
])("rejects an unsafe challenge URL", async (url) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ url, qrcode_key: "synthetic-key" })));
  await expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  expect(process.stdout.write).not.toHaveBeenCalled();
});

it.each([
  { code: 0, data: null }, { code: 0, data: [] },
  { code: 1, data: { url: qrUrl, qrcode_key: "synthetic-key" } },
  { code: 0, data: { url: qrUrl, qrcode_key: "invalid key" } },
])("rejects malformed generation responses", async (body) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
  await expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
});

it("rejects a top-level poll failure despite success-like nested data and cookies", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(new Response(JSON.stringify({ code: -1, data: { code: 0 } }), { headers: cookies() })));
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  await vi.advanceTimersByTimeAsync(3000); await assertion;
});

it("rejects oversized bodies without leaking raw protocol data", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("synthetic-private", { headers: { "content-length": "65537" } })));
  await expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  expect(vi.getTimerCount()).toBe(0);
});

it("requires space and renders a four-module quiet zone with fixed black/white colors", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies())));
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(3000); await result;
  const output = String(vi.mocked(process.stdout.write).mock.calls[0][0]);
  expect(output).toContain("\x1b[30;47m");
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split("\n");
  expect(lines.length).toBeGreaterThan(4);
  expect(lines[0].trim()).toBe("");
  expect(lines[1].trim()).toBe("");
  for (const line of lines.slice(0, -1)) {
    expect(line.startsWith("    ")).toBe(true);
    expect(line.endsWith("    ")).toBe(true);
  }
});

it("automatically opens browser preview in a narrow TTY and can reopen it while polling", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate())
    .mockResolvedValueOnce(json({ code: 86101 })).mockResolvedValueOnce(json({ code: 0 }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const input = qrInput(true);
  input.resume();
  const openBrowser = vi.fn<(path: string) => void>();
  const output = { isTTY: true, columns: 20, rows: 60, write: vi.fn() };
  const result = loginWithQr(undefined, { input, output, openBrowser });
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  const [[path]] = openBrowser.mock.calls;
  expect(await readFile(path, "utf8")).toContain("<svg");
  expect(output.write).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("终端空间不足"));
  expect(console.log).toHaveBeenCalledWith("按 b 重新打开二维码，Ctrl+C 取消");
  await vi.advanceTimersByTimeAsync(3000);
  expect(console.log).toHaveBeenCalledWith("等待使用 B站 App 扫码...");
  input.write("b");
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2));
  expect(openBrowser.mock.calls).toEqual([[path], [path]]);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toMatchObject({ dedeuserid: "20002" });
  expect(fetch).toHaveBeenCalledTimes(3);
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.listenerCount("data")).toBe(0);
  expect(input.setRawMode).not.toHaveBeenCalled();
  expect(input.readableFlowing).toBe(true);
});

it.each([
  { platform: "win32", command: "rundll32.exe", args: ["url.dll,FileProtocolHandler"] },
  { platform: "darwin", command: "open", args: [] },
  { platform: "linux", command: "xdg-open", args: [] },
])("opens a file URL with $command and shell disabled on $platform", async ({ platform, command, args }) => {
  stubPlatform(platform);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies())));
  const child = new ChildProcess();
  vi.mocked(spawn).mockReturnValue(child);
  const output = { isTTY: true, columns: 20, rows: 60, write: vi.fn() };
  const result = loginWithQr(undefined, { output });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  const [[, launcherArgs]] = vi.mocked(spawn).mock.calls;
  const fileUrl = launcherArgs?.at(-1);
  expect(fileUrl).toMatch(/^file:\/\/\//);
  expect(spawn).toHaveBeenCalledWith(command, [...args, fileUrl], expect.objectContaining({ shell: false, stdio: "ignore" }));
  child.emit("exit", 0, null);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toMatchObject({ dedeuserid: "20002" });
});

it("cleans a narrow-terminal preview when opening fails and offers manual Cookie", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate());
  vi.stubGlobal("fetch", fetch);
  const input = qrInput();
  const openBrowser = vi.fn<(path: string) => Promise<void>>().mockRejectedValue(new Error(qrUrl));
  const output = { isTTY: true, columns: 20, rows: 60, write: vi.fn() };
  const result = loginWithQr(undefined, { input, output, openBrowser });
  await expect(result).rejects.toBeInstanceOf(QrLoginError);
  await expect(result).rejects.toMatchObject({
    kind: "terminal",
    message: expect.stringMatching(/放大终端.*手动 Cookie/),
  });
  expect(openBrowser).toHaveBeenCalledOnce();
  await expect(stat(openBrowser.mock.calls[0][0])).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(input.listenerCount("data")).toBe(0);
  expect(output.write).not.toHaveBeenCalled();
  expect(process.stdout.write).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("deletes a failed browser preview and lets b retry while keeping terminal polling", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, cookies()));
  vi.stubGlobal("fetch", fetch);
  const input = qrInput();
  const openBrowser = vi.fn<(path: string) => Promise<void>>()
    .mockRejectedValueOnce(new Error(qrUrl)).mockResolvedValueOnce(undefined);
  const result = loginWithQr(undefined, { input, openBrowser });
  await vi.advanceTimersByTimeAsync(0);
  input.write("b");
  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(
    "无法打开浏览器预览，可继续扫描终端二维码，或按 b 重试。",
  ));
  expect(openBrowser).toHaveBeenCalledOnce();
  const [[failedPath]] = openBrowser.mock.calls;
  await expect(stat(failedPath)).rejects.toMatchObject({ code: "ENOENT" });
  input.write("B");
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2));
  const [, [path]] = openBrowser.mock.calls;
  expect(path).not.toBe(failedPath);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toMatchObject({ dedeuserid: "20002" });
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("synthetic");
});

it("cancels and removes the preview while the browser launcher is still running", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(generate());
  vi.stubGlobal("fetch", fetch);
  const input = qrInput();
  const openBrowser = vi.fn<(path: string) => Promise<void>>().mockImplementation(() => new Promise(() => {}));
  const output = { isTTY: true, columns: 20, rows: 60, write: vi.fn() };
  const result = loginWithQr(undefined, { input, output, openBrowser });
  const cancelled = expect(result).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  const [[path]] = openBrowser.mock.calls;
  expect(await readFile(path, "utf8")).toContain("<svg");
  input.write(Buffer.from([3]));
  await cancelled;
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(input.listenerCount("data")).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  { end: "expiry", kind: "expired" },
  { end: "network failure", kind: "network" },
  { end: "protocol failure", kind: "protocol" },
  { end: "AbortSignal", name: "AbortError" },
  { end: "SIGINT", name: "AbortError" },
  { end: "raw Ctrl+C", name: "AbortError" },
])("cleans up an opened preview and keyboard after $end", async ({ end, kind, name }) => {
  const fetch = vi.fn().mockResolvedValueOnce(generate());
  if (end === "network failure") fetch.mockRejectedValueOnce(new Error(qrUrl));
  else fetch.mockResolvedValueOnce(json({ code: end === "expiry" ? 86038 : -1 }));
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  const input = qrInput();
  const openBrowser = vi.fn<(path: string) => void>();
  const signalListeners = process.listenerCount("SIGINT");
  const result = loginWithQr(controller.signal, { input, openBrowser });
  const assertion = expect(result).rejects.toMatchObject(kind ? { kind } : { name });
  await vi.advanceTimersByTimeAsync(0);
  input.write("b");
  await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
  const [[path]] = openBrowser.mock.calls;
  expect(await readFile(path, "utf8")).toContain("<svg");
  expect(input.listenerCount("data")).toBe(1);
  expect(input.setRawMode).toHaveBeenCalledExactlyOnceWith(true);
  if (end === "AbortSignal") controller.abort(new Error(qrUrl));
  else if (end === "SIGINT") process.emit("SIGINT");
  else if (end === "raw Ctrl+C") input.write(Buffer.from([3]));
  else await vi.advanceTimersByTimeAsync(3000);
  await assertion;
  await expect(result).rejects.not.toThrow(/synthetic|auth_code|qrcode_key/);
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(input.listenerCount("data")).toBe(0);
  expect(input.isPaused()).toBe(true);
  expect(process.listenerCount("SIGINT")).toBe(signalListeners);
  expect(fetch).toHaveBeenCalledTimes(kind ? 2 : 1);
  const logs = JSON.stringify(vi.mocked(console.log).mock.calls) + JSON.stringify(vi.mocked(console.error).mock.calls);
  expect(logs).toContain("Ctrl+C");
  expect(logs).not.toMatch(/synthetic|auth_code|qrcode_key/);
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves cookie encoding and handles Expires commas conservatively", async () => {
  const headers = new Headers();
  const expiry = new Date(Date.now() + 7200000).toUTCString();
  headers.append("set-cookie", `SESSDATA=synthetic%2Fsession; Expires=${expiry}; Max-Age=3600`);
  headers.append("set-cookie", `bili_jct=synthetic-csrf; Expires=${expiry}`);
  headers.append("set-cookie", `DedeUserID=20002; Expires=${expiry}`);
  headers.append("set-cookie", "refresh_token=synthetic-discard");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, headers)));
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toEqual({ sessdata: "synthetic%2Fsession", bili_jct: "synthetic-csrf", dedeuserid: "20002", expiresAt: Date.now() + 3600000 });
});

it.each([
  ["SESSDATA=duplicate"], ["DedeUserID=0002"], ["bili_jct="],
  ["SESSDATA=bad value"], ["SESSDATA=bad,value"],
  ["SESSDATA=valid; Expires=nonsense"], ["SESSDATA=valid; Max-Age=0"],
  ["SESSDATA=valid; Max-Age=-1"], ["SESSDATA=valid; Max-Age=20; Max-Age=30"],
])("rejects duplicate or malformed credential cookies", async (extra) => {
  const headers = new Headers();
  const field = extra.slice(0, extra.indexOf("="));
  for (const existing of cookies().getSetCookie()) {
    if (extra === "SESSDATA=duplicate" || !existing.startsWith(field + "=")) headers.append("set-cookie", existing);
  }
  headers.append("set-cookie", extra);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, headers)));
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  await vi.advanceTimersByTimeAsync(3000); await assertion;
});

it("rejects successful status with missing required cookies", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 })));
  const assertion = expect(loginWithQr()).rejects.toMatchObject({ kind: "protocol" });
  await vi.advanceTimersByTimeAsync(3000); await assertion;
});

it("caps session-cookie expiry locally without inventing upstream persistence", async () => {
  const headers = new Headers();
  for (const value of ["SESSDATA=synthetic-session", "bili_jct=synthetic-csrf", "DedeUserID=20002"]) headers.append("set-cookie", value);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(generate()).mockResolvedValueOnce(json({ code: 0 }, headers)));
  const result = loginWithQr();
  await vi.advanceTimersByTimeAsync(3000);
  expect((await result).expiresAt).toBe(Date.now() + 86400000);
});

it.each(["http", "json", "transport"])("fails safely on %s errors without reflecting secrets", async (failure) => {
  const fetch = vi.fn();
  if (failure === "transport") fetch.mockRejectedValue(new Error("synthetic-secret-url"));
  else fetch.mockResolvedValue(new Response("synthetic-secret-body", { status: failure === "http" ? 500 : 200 }));
  vi.stubGlobal("fetch", fetch);
  const error = await loginWithQr().catch(error => error);
  expect(error.kind).toBe(failure === "json" ? "protocol" : "network");
  expect(error.message).not.toContain("synthetic");
  expect(vi.getTimerCount()).toBe(0);
});
