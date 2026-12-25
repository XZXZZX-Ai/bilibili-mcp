import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deriveAsrPaths, readAsrState, venvPythonExe, writeAsrState } from "../src/asr/state.js";
import { installImportRuntime, runAsrInstallation, runAsrPreflight } from "../src/asr/installer.js";
import { fetchModelFixture, modelFixtureManifest, modelFixtureBody } from "./fixtures/asr-model.js";

vi.mock("../src/asr/model-manifest.js", async () => ({
  modelFileManifest: (await import("./fixtures/asr-model.js")).modelFixtureManifest,
}));
vi.mock("../src/asr/python-manifest.js", async () => ({
  PYTHON_ARCHIVE: {
    name: "python.tar.gz", size: 6, sha256: (await import("node:crypto")).createHash("sha256").update("python").digest("hex"),
  },
}));

let root: string;
const windows = process.platform === "win32" && process.arch === "x64";
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-portable-py-"));
  vi.stubEnv("BILIBILI_ASR_PYTHON", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(noSystemPython = true) {
  const stages: string[] = [];
  const spawnFn = vi.fn(async (exe: string, args: string[]) => {
    if (args.includes("--version") && noSystemPython && !exe.startsWith(root + path.sep)) {
      return { code: 1, stdout: "", stderr: "not found" };
    }
    if (path.basename(exe) === "tar.exe") {
      expect(path.isAbsolute(exe)).toBe(true);
      expect(fs.readFileSync(args[args.indexOf("-xf") + 1], "utf8")).toBe("python");
      const target = args[args.indexOf("-C") + 1];
      expect(target.startsWith(root + path.sep)).toBe(true);
      const leaf = "Lib/site-packages/onnxruntime/tools/ort_format_model/ort_flatbuffers_py/fbs/DeprecatedNodeIndexAndKernelDefHash.py";
      expect(path.join("C:/".padEnd(86, "x"), path.relative(root, target), leaf).length).toBeLessThan(260);
      fs.writeFileSync(path.join(target, "python.exe"), "new");
      fs.writeFileSync(path.join(target, "python313.dll"), "portable");
    } else if (args.includes("venv")) {
      const python = venvPythonExe(args.at(-1)!);
      fs.mkdirSync(path.dirname(python), { recursive: true });
      fs.writeFileSync(python, "new");
    } else if (args.includes("pip")) {
      if (noSystemPython) {
        expect(args).toEqual(expect.arrayContaining(["--only-binary=:all:", "--no-cache-dir", "av==18.1.0"]));
      }
    } else if (args.includes("-c")) {
      expect(args[args.indexOf("-c") + 1]).toContain("vad_filter=True");
      expect(args[args.indexOf("-c") + 1]).toContain("local_files_only=True");
      return { code: 0, stdout: "VERIFIED", stderr: "" };
    } else if (!args.includes("--version")) throw new Error("unexpected command");
    return { code: 0, stdout: "Python 3.13.18", stderr: "" };
  });
  const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
    String(input).includes("github.com") ? new Response("python") : fetchModelFixture(input, init));
  const options = {
    asrBase: root, modelKey: "small" as const, devicePreference: "cpu" as const,
    installEnv: {}, fetchFn, spawnFn, onStage: (stage: string) => stages.push(stage),
  };
  return { stages, spawnFn, fetchFn, options };
}

it.skipIf(!windows)("falls back to portable CPython on Windows x64 for any managed model when local Python 3.9+ is absent", async () => {
  for (const modelKey of ["tiny", "base", "small"] as const) {
    const { spawnFn, fetchFn } = setup(true);
    const check = await runAsrPreflight({ asrBase: root, modelKey, spawnFn });
    expect(check).toMatchObject({ ok: true, portable: true, modelSpec: { key: modelKey } });
    expect(fetchFn).not.toHaveBeenCalled();
  }
  const { spawnFn } = setup(true);
  expect(await runAsrPreflight({ asrBase: root, modelKey: "base", pythonOverride: "missing-python", spawnFn }))
    .toMatchObject({ ok: false });
});

it.skipIf(!windows)("resumes the verified portable runtime and publishes a standard managed install without system Python", async () => {
  const { options, spawnFn, fetchFn, stages } = setup(true);
  const paths = deriveAsrPaths(root);
  expect(await runAsrPreflight(options)).toMatchObject({ ok: true, portable: true });
  expect(fetchFn).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual([]);
  fetchFn.mockImplementationOnce(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("py")); },
    pull(controller) { controller.error(new Error("offline interruption")); },
  })));
  expect((await runAsrInstallation(options)).success).toBe(false);
  expect(fs.existsSync(paths.venv)).toBe(false);
  fetchFn.mockImplementationOnce(async (_, init) => {
    expect(new Headers(init?.headers).get("range")).toBe("bytes=2-");
    return new Response("thon", { status: 206, headers: { "Content-Range": "bytes 2-5/6" } });
  });
  expect(await runAsrInstallation(options)).toMatchObject({ success: true, executionProfile: { device: "cpu" } });
  const state = readAsrState(paths.stateFile);
  expect(state).toMatchObject({ kind: "ready", modelKey: "small" });
  expect("profile" in state).toBe(false);
  expect(stages.join(" ")).toContain("Python");
  const installed = venvPythonExe(paths.venv);
  expect(fs.readFileSync(installed, "utf8")).toBe("new");
  expect(fs.readdirSync(root).some(name => name.includes("staging"))).toBe(false);
  const switchBase = { ...options, modelKey: "base" as const };
  expect(await runAsrPreflight(switchBase)).toMatchObject({ ok: true, portable: true });
  expect(await runAsrPreflight({ ...switchBase, pythonOverride: installed })).toMatchObject({ ok: false });
  expect(spawnFn.mock.calls.some(([exe]) => exe === installed)).toBe(false);
});

it.skipIf(!windows)("rejects corrupt archives, unsafe cache entries and tar errors before publication", async () => {
  const { options, spawnFn, fetchFn } = setup(true);
  const paths = deriveAsrPaths(root);
  fetchFn.mockResolvedValueOnce(new Response("wrong!"));
  expect((await runAsrInstallation(options)).success).toBe(false);
  expect(fs.existsSync(paths.venv)).toBe(false);
  const marker = path.join(root, "unowned");
  fs.writeFileSync(marker, "do not truncate");
  const cache = path.join(root, ".download-cache", "python-20261211");
  const part = path.join(cache, "python.tar.gz.part");
  fs.linkSync(marker, part);
  const previous = fetchFn.mock.calls.length;
  expect((await runAsrInstallation(options)).success).toBe(false);
  expect(fetchFn).toHaveBeenCalledTimes(previous);
  expect(fs.readFileSync(marker, "utf8")).toBe("do not truncate");
  fs.unlinkSync(part);
  const normal = spawnFn.getMockImplementation()!;
  spawnFn.mockImplementation(async (exe, args) =>
    path.basename(exe) === "tar.exe" ? { code: 2, stdout: "", stderr: "untrusted path" } : normal(exe, args));
  expect((await runAsrInstallation(options)).success).toBe(false);
  expect(fs.existsSync(paths.venv)).toBe(false);
  expect(fs.readdirSync(root).some(name => name.includes("staging"))).toBe(false);
});

it.skipIf(!windows)("preserves the previous model and marker if the new speech probe fails", async () => {
  const { options, spawnFn, fetchFn } = setup(false);
  const paths = deriveAsrPaths(root);
  const python = venvPythonExe(paths.venv);
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "old");
  fs.mkdirSync(paths.model);
  for (const file of modelFixtureManifest("small")) fs.writeFileSync(path.join(paths.model, file.name), modelFixtureBody("small", file.name));
  writeAsrState(paths.stateFile, "small");
  const before = fs.readFileSync(paths.stateFile);
  const normal = spawnFn.getMockImplementation()!;
  spawnFn.mockImplementation(async (exe, args) => args.includes("-c")
    ? { code: 23, stdout: "FAILED:model_probe_failed", stderr: "" } : normal(exe, args));
  const result = await runAsrInstallation({ ...options, pythonOverride: "trusted-fixture", devicePreference: "cpu" });
  expect(result).toMatchObject({ success: false, failureCategory: "model_probe_failed" });
  expect(fetchFn).not.toHaveBeenCalled();
  expect(fs.readFileSync(paths.stateFile)).toEqual(before);
  expect(fs.readFileSync(python, "utf8")).toBe("old");
  expect(fs.readdirSync(root).some(name => name.includes("staging"))).toBe(false);
});

it.skipIf(!windows)("can install just the verified runtime for an import without system Python", async () => {
  const { spawnFn, fetchFn } = setup(true);
  const paths = deriveAsrPaths(root);
  const check = { asrBase: root, runtimeOnly: true, spawnFn };
  expect(await runAsrPreflight({ ...check, pythonOverride: "unavailable" })).toMatchObject({ ok: false });
  expect(await runAsrPreflight(check)).toMatchObject({ ok: true, portable: true, modelDownloadBytes: 0 });
  expect(fetchFn).not.toHaveBeenCalled();
  await installImportRuntime(paths, spawnFn, undefined, fetchFn);
  expect(fetchFn).toHaveBeenCalledOnce();
  expect(fs.existsSync(venvPythonExe(paths.venv))).toBe(true);
  expect(fs.existsSync(paths.model)).toBe(false);
  expect(fs.existsSync(paths.stateFile)).toBe(false);
});

it("does not promise runtime-only reuse over an existing damaged environment", async () => {
  const paths = deriveAsrPaths(root);
  fs.mkdirSync(paths.venv);
  const { spawnFn } = setup(true);
  const result = await runAsrPreflight({ asrBase: root, runtimeOnly: true, spawnFn });
  expect(result).toMatchObject({ ok: false, suggestion: expect.stringContaining("修复") });
  expect(spawnFn).not.toHaveBeenCalled();
});

it.skipIf(!windows)("switches to the installed provider only when the ready marker is published", async () => {
  const { options } = setup(true);
  const paths = deriveAsrPaths(path.join(root, "managed"));
  const file = paths.root + ".local.json";
  const previous = JSON.stringify({ kind: "service", endpoint: "http://127.0.0.1:3000", model: "test", format: "json", useKey: false });
  fs.writeFileSync(file, previous);
  const rename = fs.renameSync;
  const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === paths.stateFile) throw new Error("cannot publish");
    rename(from, to);
  });
  const settings = { ...options, asrBase: paths.root };
  expect((await runAsrInstallation(settings)).success).toBe(false);
  expect(fs.readFileSync(file, "utf8")).toBe(previous);
  fail.mockRestore();
  expect((await runAsrInstallation(settings)).success).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
});
