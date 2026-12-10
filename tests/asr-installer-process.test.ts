import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchModelFixture } from "./fixtures/asr-model.js";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
}));
vi.mock("../src/asr/model-manifest.js", async () => ({
  modelFileManifest: (await import("./fixtures/asr-model.js")).modelFixtureManifest,
}));

import { discoverPython, runAsrInstallation, runAsrPreflight } from "../src/asr/installer.js";

function createChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit("close", null));
    return true;
  });
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("ASR installer subprocess containment", () => {
  it("kills default Python discovery after 64 KiB of output", async () => {
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const discovery = discoverPython(undefined, "synthetic-python");

    child.stdout.write(Buffer.alloc(32 * 1024));
    child.stderr.write(Buffer.alloc(32 * 1024));
    expect(child.kill).not.toHaveBeenCalled();
    child.stderr.write("!");

    await expect(discovery).rejects.toThrow(
      "ASR installer subprocess output exceeded its limit",
    );
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(spawnMock).toHaveBeenCalledWith(
      "synthetic-python",
      ["-I", "--version"],
      expect.objectContaining({
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      }),
    );
  });

  it("kills default Python discovery after its 15-second deadline", async () => {
    vi.useFakeTimers();
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const discovery = discoverPython(undefined, "synthetic-python");
    const rejection = expect(discovery).rejects.toThrow(
      "ASR installer subprocess exceeded its time limit",
    );

    await vi.advanceTimersByTimeAsync(15_001);

    await rejection;
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(spawnMock).toHaveBeenCalledWith(
      "synthetic-python",
      ["-I", "--version"],
      expect.objectContaining({
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      }),
    );
  });
});

describe("ASR installer heartbeat", () => {
  it.each(["success", "failure", "abort", "observer error"])("emits periodic progress and clears timers on %s", async (outcome) => {
    vi.useFakeTimers();
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bilibili-asr-heartbeat-"));
    const asrBase = path.join(temp, "asr");
    const onStage = vi.fn((stage: string) => {
      if (outcome === "observer error" && stage.includes("已耗时 2 秒")) {
        throw new Error("synthetic progress observer error");
      }
    });
    const controller = new AbortController();
    const milestones = new EventEmitter();
    const downloadReached = once(milestones, "download");
    const verifyReached = once(milestones, "verify");
    const fetchFn: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/model.bin")) {
        const gate = once(milestones, "continue");
        milestones.emit("download");
        await gate;
      }
      return fetchModelFixture(input, init);
    };
    const children: { args: string[]; child: ReturnType<typeof createChild> }[] = [];
    spawnMock.mockImplementation((_file: string, args: string[]) => {
      const child = createChild();
      children.push({ args, child });
      if (args[2]?.includes("WhisperModel")) milestones.emit("verify");
      return child;
    });
    const finish = async (index: number, stdout = "", code = 0) => {
      const { child } = children[index];
      child.stdout.write(stdout);
      child.emit("close", code);
      await vi.advanceTimersByTimeAsync(0);
    };

    try {
      const installation = runAsrInstallation({
        asrBase, pythonOverride: "synthetic-python", modelKey: "tiny", devicePreference: "cpu",
        onStage, heartbeatIntervalMs: 1_000, signal: controller.signal,
        fetchFn, installEnv: { https_proxy: "http://synthetic-proxy.example" },
      });
      await finish(0, "Python 3.12.0\n");
      expect(children[1].args).toContain("venv");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onStage.mock.calls).toEqual([
        ["正在创建虚拟环境..."],
        ["正在创建虚拟环境...（已耗时 1 秒）"],
        ["正在创建虚拟环境...（已耗时 2 秒）"],
      ]);

      if (outcome === "abort") {
        controller.abort();
        expect(vi.getTimerCount()).toBe(0);
        expect(await installation).toMatchObject({ success: false, error: expect.stringContaining("aborted") });
        expect(children[1].child.kill).toHaveBeenCalledWith("SIGKILL");
      } else if (outcome === "failure") {
        await finish(1, "", 1);
        expect(await installation).toMatchObject({ success: false, error: expect.stringContaining("venv creation failed") });
      } else if (outcome === "observer error") {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenCalledTimes(3);
        await finish(1);
        expect(await installation).toMatchObject({ success: false, error: "synthetic progress observer error" });
      } else {
        await finish(1);
        expect(children[2].args).toContain("pip");
        expect(spawnMock.mock.calls[2][2].env.HTTPS_PROXY).toBe("http://synthetic-proxy.example");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith("正在安装受控 ASR 运行时...（已耗时 1 秒）");
        await finish(2);
        await downloadReached;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith(expect.stringMatching(/正在下载模型.*ModelScope 20 \/ 84 字节.*已耗时 1 秒/));
        milestones.emit("continue");
        await verifyReached;
        expect(children[3].args[2]).toContain("WhisperModel");
        expect(spawnMock.mock.calls[3][2].env).toMatchObject({ HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" });
        expect(spawnMock.mock.calls[3][2].env).not.toHaveProperty("HTTPS_PROXY");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith(expect.stringMatching(/正在验证.*已耗时 1 秒/));
        await finish(3, "VERIFIED\n");
        expect(await installation).toMatchObject({ success: true });
      }

      expect(vi.getTimerCount()).toBe(0);
      expect(children).toHaveLength(outcome === "success" ? 4 : 2);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("ends a stalled preflight probe within five seconds without touching the target", async () => {
    vi.useFakeTimers();
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bilibili-asr-preflight-timeout-"));
    try {
      const child = createChild();
      spawnMock.mockReturnValue(child);
      const preflight = runAsrPreflight({ asrBase: path.join(temp, "asr"), pythonOverride: "synthetic-python" });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(await preflight).toMatchObject({ ok: false, reason: expect.stringContaining("5 秒") });
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(spawnMock).toHaveBeenCalledTimes(1);
      if (process.platform === "win32") {
        expect(spawnMock.mock.calls[0][2].env.PYTHON_MANAGER_AUTOMATIC_INSTALL).toBe("0");
      }
      expect(fs.readdirSync(temp)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
