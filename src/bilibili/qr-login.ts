import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadStream, WriteStream } from "node:tty";
import { pathToFileURL } from "node:url";
import qrcode from "qrcode-generator";
import type { BilibiliCredentials } from "../utils/credentials.js";
import { parseBoundedJsonResponse } from "../utils/bounded-response.js";
import { abortableDelay, createAbortError, linkAbortSignal, throwIfAborted } from "../security/operation-context.js";

export class QrLoginError extends Error {
  constructor(public readonly kind: "expired" | "network" | "protocol" | "terminal") {
    super({
      expired: "二维码已过期，请重新生成。",
      network: "扫码请求失败或超时，请检查网络后重试。",
      protocol: "扫码响应异常，未获得可用凭证；请重试或使用手动 Cookie。",
      terminal: "二维码需要可交互的输入和输出，并有足够空间；请放大终端后重试，或选择手动 Cookie。",
    }[kind]);
    this.name = "QrLoginError";
  }
}

type QrTerminalOutput = Pick<WriteStream, "isTTY" | "columns" | "rows" | "write">;

interface QrLoginOptions {
  input?: Pick<ReadStream, "isTTY" | "isRaw" | "setRawMode" | "on" | "removeListener" | "pause" | "resume" | "readableFlowing">;
  output?: QrTerminalOutput;
  openBrowser?: (path: string) => void | Promise<void>;
}

type QrMatrix = ReturnType<typeof qrcode>;

const quietZone = 4;

function isLegacyWindowsConsole() {
  // conhost lacks both markers; its CJK fonts often render block glyphs with
  // gaps or as hollow boxes, making the QR unscannable. Color cells avoid any
  // glyph dependency.
  return process.platform === "win32" && !process.env.WT_SESSION && !process.env.TERM_PROGRAM;
}

function displayTerminalQr(qr: QrMatrix, terminal: QrTerminalOutput): boolean {
  const size = qr.getModuleCount();
  const width = size + 2 * quietZone;
  const legacy = isLegacyWindowsConsole();
  const columns = terminal.columns ?? 0, rows = terminal.rows ?? 0;
  const qrColumns = legacy ? 2 * width : width;
  const qrRows = legacy ? width : Math.ceil(width / 2);
  if (columns <= qrColumns || rows < qrRows + 6) return false;
  const dark = (row: number, col: number) => row >= quietZone && row < size + quietZone
    && col >= quietZone && col < size + quietZone && qr.isDark(row - quietZone, col - quietZone);
  let output = "";
  if (legacy) {
    for (let row = 0; row < width; row++) {
      for (let col = 0; col < width; col++) {
        output += dark(row, col) ? "\x1b[40m  " : "\x1b[47m  ";
      }
      output += "\x1b[0m\n";
    }
  } else {
    for (let row = 0; row < width; row += 2) {
      output += "\x1b[30;47m";
      for (let col = 0; col < width; col++) {
        const upper = dark(row, col), lower = dark(row + 1, col);
        output += upper ? (lower ? "█" : "▀") : (lower ? "▄" : " ");
      }
      output += "\x1b[0m\n";
    }
  }
  console.log("请使用手机 B站 App 扫描下方二维码，并在手机上确认登录。");
  terminal.write(output);
  console.log("按 b 在浏览器中打开高清二维码，Ctrl+C 取消");
  return true;
}

function previewHtml(qr: QrMatrix): string {
  const size = qr.getModuleCount();
  const width = size + 2 * quietZone;
  const path: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) path.push(`M${col + quietZone} ${row + quietZone}h1v1h-1z`);
    }
  }
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>B站扫码登录</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center">
<svg viewBox="0 0 ${width} ${width}" style="width:min(90vmin,640px)" shape-rendering="crispEdges" role="img" aria-label="B站登录二维码">
<rect width="${width}" height="${width}" fill="#fff"/>
<path d="${path.join("")}" fill="#000"/>
</svg>
</body>
</html>`;
}

function openPreviewInBrowser(path: string): Promise<void> {
  const fileUrl = pathToFileURL(path).href;
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", fileUrl] : [fileUrl];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("无法打开二维码预览。"));
    });
    child.unref();
  });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QrLoginError("protocol");
  return value as Record<string, unknown>;
}

function candidateFromCookies(headers: Headers): BilibiliCredentials {
  const values = new Map<string, string>();
  const now = Date.now();
  let expiresAt = now + 30 * 24 * 60 * 60 * 1000;
  const cookies = headers.getSetCookie(); // Preserves Expires commas; no comma splitting.
  if (cookies.join("").length > 16_384) throw new QrLoginError("protocol");
  for (const cookie of cookies) {
    const [pair, ...attributes] = cookie.split(";");
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator).trim();
    if (!["SESSDATA", "bili_jct", "DedeUserID"].includes(name)) continue;
    const value = pair.slice(separator + 1);
    if (values.has(name) || !/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(value)) {
      throw new QrLoginError("protocol");
    }
    values.set(name, value);
    const expiryAttributes = new Set<string>();
    for (const attribute of attributes) {
      const index = attribute.indexOf("=");
      const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
      if (key !== "max-age" && key !== "expires") continue;
      if (expiryAttributes.has(key) || index < 0) throw new QrLoginError("protocol");
      expiryAttributes.add(key);
      const text = attribute.slice(index + 1).trim();
      let expiry: number;
      if (key === "max-age") {
        if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new QrLoginError("protocol");
        expiry = now + Number(text) * 1000;
      } else {
        expiry = Date.parse(text);
      }
      if (!Number.isFinite(expiry) || expiry <= now) throw new QrLoginError("protocol");
      expiresAt = Math.min(expiresAt, expiry);
    }
    // Session cookies have no durable expiry; limit local reuse to one day.
    if (expiryAttributes.size === 0) expiresAt = Math.min(expiresAt, now + 86_400_000);
  }
  const sessdata = values.get("SESSDATA"), bili_jct = values.get("bili_jct"), dedeuserid = values.get("DedeUserID");
  if (!sessdata || !bili_jct || !dedeuserid || !/^[1-9]\d*$/.test(dedeuserid)) throw new QrLoginError("protocol");
  return { sessdata, bili_jct, dedeuserid, expiresAt };
}

async function request(url: string, signal: AbortSignal) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const unlink = linkAbortSignal(signal, controller);
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal, redirect: "error", credentials: "omit",
      headers: { Accept: "application/json" }, cache: "no-store",
    });
    throwIfAborted(controller.signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new QrLoginError("network");
    }
    let raw: unknown;
    try {
      raw = await parseBoundedJsonResponse(response, 65_536, "QR login response");
    } catch {
      throwIfAborted(controller.signal);
      throw new QrLoginError("protocol");
    }
    throwIfAborted(controller.signal);
    const body = object(raw);
    if (body.code !== 0) throw new QrLoginError("protocol");
    return { data: object(body.data), headers: response.headers };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof QrLoginError) throw error;
    throw new QrLoginError("network");
  } finally {
    clearTimeout(timer);
    unlink();
    controller.abort();
  }
}

export async function loginWithQr(signal?: AbortSignal, options?: QrLoginOptions): Promise<BilibiliCredentials> {
  throwIfAborted(signal);
  const { input = process.stdin, output = process.stdout, openBrowser = openPreviewInBrowser } = options ?? {};
  if (!input.isTTY || !output.isTTY) throw new QrLoginError("terminal");
  const attempt = new AbortController();
  const unlink = linkAbortSignal(signal, attempt);
  const interrupt = () => attempt.abort(createAbortError());
  process.on("SIGINT", interrupt);
  const deadline = Date.now() + 180_000;
  const timer = setTimeout(() => attempt.abort(new QrLoginError("expired")), 180_000);
  let stopListening: (() => void) | undefined;
  let previewFile: string | undefined;
  let previewReady: Promise<string> | undefined;
  const removePreview = async () => {
    if (previewFile) {
      try {
        await rm(previewFile, { force: true });
      } catch {
        console.error("无法清理临时二维码预览文件，请检查系统临时目录。");
        return;
      }
      previewFile = undefined;
    }
    previewReady = undefined;
  };
  try {
    const { data } = await request("https://passport.bilibili.com/x/passport-login/web/qrcode/generate", attempt.signal);
    if (typeof data.qrcode_key !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(data.qrcode_key) || typeof data.url !== "string" || data.url.length > 2048) {
      throw new QrLoginError("protocol");
    }
    let url: URL;
    try { url = new URL(data.url); } catch { throw new QrLoginError("protocol"); }
    if (url.protocol !== "https:" || url.hostname !== "account.bilibili.com" || url.port || url.username || url.password || url.hash || url.pathname !== "/h5/account-h5/auth/scan-web") {
      throw new QrLoginError("protocol");
    }
    const qr = qrcode(0, "M");
    qr.addData(url.href, "Byte");
    qr.make();
    const fitsTerminal = displayTerminalQr(qr, output);
    const writePreview = async () => {
      const path = join(tmpdir(), `bilibili-mcp-qr-${randomUUID()}.html`);
      const file = await open(path, "wx", 0o600);
      previewFile = path;
      try {
        await file.writeFile(previewHtml(qr), "utf8");
      } finally {
        await file.close();
      }
      return path;
    };
    let opening = false;
    let reopen = false;
    const showPreview = async () => {
      if (attempt.signal.aborted) return;
      if (opening) {
        reopen = true;
        return;
      }
      opening = true;
      try {
        const path = await (previewReady ??= writePreview());
        throwIfAborted(attempt.signal);
        await openBrowser(path);
      } catch {
        if (attempt.signal.aborted) return;
        if (!fitsTerminal) {
          attempt.abort(new QrLoginError("terminal"));
        } else {
          await removePreview();
          if (!attempt.signal.aborted) console.error("无法打开浏览器预览，可继续扫描终端二维码，或按 b 重试。");
        }
      } finally {
        opening = false;
        if (reopen) {
          reopen = false;
          void showPreview();
        }
      }
    };
    const onData = (chunk: Buffer | string) => {
      const keys = chunk.toString();
      if (keys.includes("\x03")) interrupt();
      else if (/^[bB]+$/.test(keys)) void showPreview();
    };
    const wasRaw = input.isRaw;
    const wasFlowing = input.readableFlowing === true;
    stopListening = () => {
      input.removeListener("data", onData);
      if (!wasFlowing) input.pause();
      if (!wasRaw) input.setRawMode(false);
    };
    if (!wasRaw) input.setRawMode(true);
    input.on("data", onData);
    input.resume();
    if (!fitsTerminal) {
      console.log("终端空间不足，正在浏览器中打开高清二维码。请使用手机 B站 App 扫码并确认登录。");
      console.log("按 b 重新打开二维码，Ctrl+C 取消");
      void showPreview();
    }
    let lastCode: number | undefined;
    while (true) {
      await abortableDelay(3000, attempt.signal);
      const response = await request(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(data.qrcode_key)}`, attempt.signal);
      const code = response.data.code;
      if (code === 0) return candidateFromCookies(response.headers);
      if (code === 86038) throw new QrLoginError("expired");
      if (code !== 86101 && code !== 86090) throw new QrLoginError("protocol");
      if (code !== lastCode) console.log(code === 86101 ? "等待使用 B站 App 扫码..." : "已扫码，请在手机 B站 App 确认登录。");
      lastCode = code;
    }
  } catch (error) {
    throwIfAborted(signal);
    if (attempt.signal.aborted) {
      const reason: unknown = attempt.signal.reason;
      if (reason instanceof QrLoginError) throw reason;
      throwIfAborted(attempt.signal);
    }
    if (Date.now() >= deadline) throw new QrLoginError("expired");
    if (error instanceof QrLoginError) throw error;
    throw new QrLoginError("protocol");
  } finally {
    clearTimeout(timer);
    unlink();
    attempt.abort();
    try {
      stopListening?.();
    } catch {
      console.error("无法恢复终端输入状态。");
    } finally {
      process.removeListener("SIGINT", interrupt);
      await previewReady?.catch(() => undefined);
      await removePreview();
    }
  }
}
