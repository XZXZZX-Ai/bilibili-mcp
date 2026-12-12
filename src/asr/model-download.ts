import { createHash } from "node:crypto";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";
import { linkAbortSignal, throwIfAborted } from "../security/operation-context.js";
import { modelFileManifest, type AsrModelFile } from "./model-manifest.js";
import { PYTHON_ARCHIVE } from "./python-manifest.js";
import type { AsrModelSpec } from "./state.js";

const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 45 * 60 * 1_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type ModelResponse = Response | Awaited<ReturnType<typeof undiciFetch>>;

type ModelFetch = (url: URL, init: {
  headers: Record<string, string>;
  redirect: "manual";
  credentials: "omit";
  signal: AbortSignal;
}) => Promise<ModelResponse>;

interface DownloadProgress {
  source: string;
  downloadedBytes: number;
  totalBytes: number;
}

interface DownloadModelOptions {
  asrRoot: string;
  modelSpec: AsrModelSpec;
  installEnv: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

class ModelSourceError extends Error {}
class ResumedModelIntegrityError extends ModelSourceError {}

export function parseNoProxySubnets(value: string): BlockList {
  const invalid = "NO_PROXY must contain hosts, host suffixes, or IP subnets";
  if (!/^[\w.*:\[\], /\t-]*$/.test(value)) throw new Error(invalid);
  const subnets = new BlockList();
  for (const entry of value.split(/[,\s]+/)) {
    if (!entry.includes("/")) continue;
    const [network, prefix, extra] = entry.split("/");
    const family = isIP(network);
    if (!family || extra !== undefined || !/^\d+$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)) {
      throw new Error(invalid);
    }
    subnets.addSubnet(network, Number(prefix), family === 4 ? "ipv4" : "ipv6");
  }
  return subnets;
}

function cachePath(root: string, model: AsrModelSpec): string {
  return path.resolve(root, ".download-cache", `${model.key}-${model.revision}`);
}

export function nearestSafeDirectory(target: string, lstatSync: typeof fs.lstatSync = fs.lstatSync): string | null {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let existing = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    const current = path.join(existing, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    existing = current;
  }
  return existing;
}

function inspectCache(root: string, model: AsrModelSpec | "python-20261211", create: boolean): string {
  const directory = typeof model === "string" ? path.resolve(root, ".download-cache", model) : cachePath(root, model);
  if (nearestSafeDirectory(directory) === null) throw new Error("ASR download cache directory is unsafe");
  if (create) {
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    for (const component of [path.dirname(directory), directory]) {
      if (process.platform !== "win32" && (fs.lstatSync(component).mode & 0o777) !== 0o700) {
        fs.chmodSync(component, 0o700);
      }
    }
  }
  return directory;
}

function checkedFileSize(filename: string, shared = false): number {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat === undefined) return 0;
  if (!stat.isFile() || stat.isSymbolicLink() || (!shared && stat.nlink !== 1)) throw new Error("ASR download cache file is unsafe");
  return stat.size;
}

export function modelDownloadBudget(root: string, model: AsrModelSpec): { modelBytes: number; cachedBytes: number } {
  const directory = inspectCache(root, model, false);
  let modelBytes = 0;
  let cachedBytes = 0;
  for (const { name, size } of modelFileManifest(model.key)) {
    const file = path.join(directory, name);
    const complete = checkedFileSize(file);
    const partial = checkedFileSize(`${file}.part`);
    modelBytes += size;
    if (complete === size) cachedBytes += size;
    else if (partial <= size) cachedBytes += partial;
  }
  return { modelBytes, cachedBytes };
}

export async function matchesManifest(filename: string, file: AsrModelFile, signal?: AbortSignal, shared = false): Promise<boolean> {
  if (checkedFileSize(filename, shared) !== file.size) return false;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filename, { signal })) hash.update(chunk);
  return hash.digest("hex") === file.sha256;
}

async function discardBody(response: ModelResponse): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function fetchModelFile(
  fetchFn: ModelFetch,
  url: URL,
  signal: AbortSignal,
  offset: number,
): Promise<ModelResponse> {
  const headers: Record<string, string> = { "accept-encoding": "identity" };
  if (offset > 0) headers.range = `bytes=${offset}-`;
  for (let redirects = 0; ; redirects++) {
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new ModelSourceError("unsafe HTTPS target");
    }
    let response: ModelResponse;
    try {
      response = await fetchFn(url, { headers, redirect: "manual", credentials: "omit", signal });
    } catch {
      throw new ModelSourceError("connection failed");
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    await discardBody(response);
    if (redirects >= MAX_REDIRECTS || !location || !URL.canParse(location, url)) {
      throw new ModelSourceError("invalid redirect");
    }
    url = new URL(location, url);
  }
}

async function writeModelPart(
  response: ModelResponse,
  part: string,
  size: number,
  offset: number,
  signal: AbortSignal,
  onBytes: (bytes: number) => void,
): Promise<boolean> {
  const reader = response.body?.getReader();
  if (reader === undefined) return false;
  let bytes = offset;
  try {
    throwIfAborted(signal);
    const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0) |
      (offset > 0 ? fs.constants.O_APPEND : fs.constants.O_CREAT);
    const target = await fs.promises.open(part, flags, 0o600);
    try {
      const opened = await target.stat({ bigint: true });
      const entry = fs.lstatSync(part, { bigint: true });
      if (!entry.isFile() || opened.nlink !== 1n || entry.ino !== opened.ino || entry.dev !== opened.dev ||
          (offset > 0 && opened.size !== BigInt(offset))) {
        throw new Error("ASR download cache file changed during transfer");
      }
      throwIfAborted(signal);
      if (offset === 0) await target.truncate(0);
      onBytes(bytes);
      for (;;) {
        throwIfAborted(signal);
        const next = await reader.read().catch(() => { throw new ModelSourceError("response interrupted"); });
        if (next.done) return bytes === size;
        bytes += next.value.byteLength;
        if (bytes > size) return false;
        await target.writeFile(next.value);
        onBytes(bytes);
      }
    } finally {
      await target.close();
    }
  } finally {
    reader.releaseLock();
    await discardBody(response);
  }
}

async function downloadModelFile(
  fetchFn: ModelFetch,
  url: URL,
  file: AsrModelFile,
  destination: string,
  signal: AbortSignal,
  onBytes: (bytes: number) => void,
): Promise<void> {
  const part = `${destination}.part`;
  let offset = checkedFileSize(part);
  onBytes(offset);
  let response = await fetchModelFile(fetchFn, url, signal, offset);
  let contentRange = response.headers.get("content-range");
  if (offset > 0 && (response.status === 416 || (response.status === 200 && contentRange !== null))) {
    await discardBody(response);
    if (response.status === 416) {
      fs.unlinkSync(part);
      onBytes(0);
    }
    offset = 0;
    response = await fetchModelFile(fetchFn, url, signal, offset);
    contentRange = response.headers.get("content-range");
  }
  if (response.status === 200 && contentRange === null) {
    offset = 0;
  } else if (offset === 0 || response.status !== 206 || contentRange !== `bytes ${offset}-${file.size - 1}/${file.size}`) {
    await discardBody(response);
    throw new ModelSourceError(`unexpected HTTP response (${response.status})`);
  }
  const complete = await writeModelPart(response, part, file.size, offset, signal, onBytes);
  if (!complete || !await matchesManifest(part, file, signal)) {
    fs.rmSync(part, { force: true });
    if (offset > 0) throw new ResumedModelIntegrityError("size or SHA-256 mismatch");
    throw new ModelSourceError("size or SHA-256 mismatch");
  }
  fs.renameSync(part, destination);
}

async function tryModelSource(
  request: ModelFetch,
  url: URL,
  file: AsrModelFile,
  destination: string,
  signal: AbortSignal | undefined,
  onBytes: (bytes: number) => void,
  retryBadResume: boolean,
): Promise<void> {
  const controller = new AbortController();
  const unlinkAbort = linkAbortSignal(signal, controller);
  const deadline = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  const idle = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_TIMEOUT_MS);
  const attempt = () => downloadModelFile(request, url, file, destination, controller.signal, (bytes) => {
    idle.refresh();
    onBytes(bytes);
  });
  try {
    await attempt().catch((error: unknown) => {
      if (retryBadResume && error instanceof ResumedModelIntegrityError) return attempt();
      throw error;
    });
  } catch (error) {
    throwIfAborted(signal);
    if (controller.signal.aborted) throw new ModelSourceError("download timed out");
    throw error;
  } finally {
    clearTimeout(deadline);
    clearTimeout(idle);
    unlinkAbort();
  }
}

export async function downloadModel({
  asrRoot, modelSpec, installEnv, fetchFn, signal, onProgress,
}: DownloadModelOptions): Promise<string> {
  throwIfAborted(signal);
  const directory = inspectCache(asrRoot, modelSpec, true);
  const files = modelFileManifest(modelSpec.key);
  const { repository, revision } = modelSpec;
  const sources = [
    { name: "ModelScope", base: new URL(`https://modelscope.cn/models/${repository}/resolve/master/`) },
    { name: "Hugging Face", base: new URL(`https://huggingface.co/${repository}/resolve/${revision}/`) },
  ];
  if (installEnv.HF_ENDPOINT) {
    const base = new URL(installEnv.HF_ENDPOINT);
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/${repository}/resolve/${revision}/`;
    sources.unshift({ name: "Custom HF_ENDPOINT", base });
  }
  return downloadFiles({ installEnv, fetchFn, signal, onProgress }, directory, files, sources);
}

type FileOptions = Omit<DownloadModelOptions, "modelSpec" | "asrRoot">;

export async function downloadPortablePython(asrRoot: string, options: FileOptions): Promise<string> {
  throwIfAborted(options.signal);
  const directory = inspectCache(asrRoot, "python-20261211", true);
  await downloadFiles(options, directory, [PYTHON_ARCHIVE], [{
    name: "Astral", base: new URL("https://github.com/astral-sh/python-build-standalone/releases/download/20261211/"),
  }]);
  return path.join(directory, PYTHON_ARCHIVE.name);
}

async function downloadFiles(
  { installEnv, fetchFn, signal, onProgress }: FileOptions,
  directory: string, files: readonly AsrModelFile[], sources: { name: string; base: URL }[],
) {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const agentOptions = { connections: 1, pipelining: 0 };
  const proxy = installEnv.HTTPS_PROXY ?? installEnv.ALL_PROXY ?? installEnv.HTTP_PROXY;
  const noProxy = installEnv.NO_PROXY ?? "";
  const subnets = parseNoProxySubnets(noProxy);
  const direct = fetchFn ? undefined : new Agent(agentOptions);
  const proxied = !fetchFn && proxy
    ? new EnvHttpProxyAgent({ ...agentOptions, httpProxy: "", httpsProxy: proxy, noProxy })
    : undefined;
  const request: ModelFetch = fetchFn ?? ((input, init) => {
    const host = input.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    const bypassProxy = family !== 0 && subnets.check(host, family === 4 ? "ipv4" : "ipv6");
    return undiciFetch(input, { ...init, dispatcher: bypassProxy ? direct : proxied ?? direct });
  });

  let verifiedBytes = 0;
  try {
    for (const file of files) {
      throwIfAborted(signal);
      const destination = path.join(directory, file.name);
      const part = `${destination}.part`;
      const partialSize = checkedFileSize(part);
      if (await matchesManifest(destination, file, signal)) {
        fs.rmSync(part, { force: true });
      } else {
        fs.rmSync(destination, { force: true });
        if (partialSize === file.size && await matchesManifest(part, file, signal)) {
          fs.renameSync(part, destination);
        } else {
          if (partialSize >= file.size) fs.unlinkSync(part);
          const failures: string[] = [];
          for (const { name, base } of sources) {
            const url = new URL(base);
            url.pathname += encodeURIComponent(file.name);
            try {
              await tryModelSource(request, url, file, destination, signal, (bytes) => {
                onProgress?.({ source: name, downloadedBytes: verifiedBytes + bytes, totalBytes });
              }, name === "Hugging Face" || name === "Astral");
              break;
            } catch (error) {
              throwIfAborted(signal);
              if (!(error instanceof ModelSourceError)) throw error;
              failures.push(`${name}: ${error.message}`);
            }
          }
          if (failures.length === sources.length) {
            throw new Error(`ASR model download failed for ${file.name} (${failures.join("; ")})`);
          }
        }
      }
      verifiedBytes += file.size;
      onProgress?.({ source: "已校验", downloadedBytes: verifiedBytes, totalBytes });
    }
    return directory;
  } finally {
    await Promise.all([direct?.destroy(), proxied?.destroy()]);
  }
}
