import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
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
    const children: { args: string[]; child: ReturnType<typeof createChild> }[] = [];
    spawnMock.mockImplementation((_file: string, args: string[]) => {
      const child = createChild();
      children.push({ args, child });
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
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith("正在安装受控 ASR 运行时...（已耗时 1 秒）");
        await finish(2);
        expect(children[3].args[2]).toContain("snapshot_download");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith(expect.stringMatching(/正在下载模型.*Hugging Face.*已耗时 1 秒/));
        for (const file of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) {
          fs.writeFileSync(path.join(children[3].args[5], file), "placeholder");
        }
        await finish(3, "DOWNLOADED\n");
        expect(children[4].args[2]).toContain("WhisperModel");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onStage).toHaveBeenLastCalledWith(expect.stringMatching(/正在验证.*已耗时 1 秒/));
        await finish(4, "VERIFIED\n");
        expect(await installation).toMatchObject({ success: true });
      }

      expect(vi.getTimerCount()).toBe(0);
      expect(children).toHaveLength(outcome === "success" ? 5 : 2);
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
