#!/usr/bin/env node

// CLI entry point
import { Command } from "commander";
import os from "os";
import { fileURLToPath } from "url";
import { server } from "./server.js";
import { credentialManager, type BilibiliCredentials } from "./utils/credentials.js";
import { readHiddenCredentialPaste } from "./utils/credential-input.js";
import {
  credentialFields,
  credentialFieldLabels,
  parseCredentialPaste,
  type CredentialField,
} from "./utils/credential-paste.js";
import {
  CREDENTIAL_RELOAD_ZH,
  CREDENTIAL_SETUP_COMMAND,
  CREDENTIAL_SETUP_ZH,
} from "./utils/credential-guidance.js";
import { checkLoginStatus } from "./bilibili/http.js";
import { loginWithQr, QrLoginError } from "./bilibili/qr-login.js";
import { BilibiliAPIError } from "./utils/errors.js";
import { throwIfAborted, createAbortError } from "./security/operation-context.js";
import { redactSecrets } from "./utils/logger.js";
import { buildPackageUpdateInfo } from "./utils/update-check.js";
import { BoundedStdioServerTransport } from "./server/bounded-stdio-transport.js";

import {
  readAsrState,
  deriveAsrPaths,
  resolveDevicePreference,
  RETIRED_FUNASR_GUIDANCE_EN,
  RETIRED_FUNASR_GUIDANCE_ZH,
  type AsrDevicePreference,
  type AsrFailureCategory,
  type LocalAsrSummary,
  ASR_MODEL_SPECS,
  resolveModelSpec,
  type AsrModelKey,
  type AsrModelSpec,
} from "./asr/state.js";
import { choosePreset, manageAsr, recommendAsr, reuseModel } from "./cli-asr.js";
import { readPreset } from "./asr/selection.js";
import type { AsrPreset } from "./asr/policy.js";
import { activeAsrSummary } from "./asr/provider.js";
import { runAsrInstallation, runAsrPreflight, supportsMandarin, type InstallResult } from "./asr/installer.js";

const ASR_MODEL_TIER_DESCRIPTIONS: Record<AsrModelKey, string> = {
  tiny: "速度优先：适合快速提取和长视频初筛，准确率相对较低",
  base: "均衡：兼顾速度、质量和资源占用",
  small: "质量优先：耗时和内存占用更高",
};

type AsrSetupResult = Pick<
  InstallResult,
  | "success"
  | "error"
  | "executionProfile"
  | "failureCategory"
  | "allowFallback"
  | "failureDevice"
  | "gpuFailureCategory"
>;

const ASR_GPU_FAILURE_EXPLANATIONS: Record<AsrFailureCategory, string> = {
  no_nvidia_gpu: "当前环境没有检测到可用的 NVIDIA GPU",
  cuda_runtime_missing: "CUDA、cuBLAS 或 cuDNN 运行组件无法由当前 ASR 进程加载",
  runtime_version_mismatch: "NVIDIA 驱动、CUDA 组件或受控 ASR 运行时版本不兼容",
  model_probe_failed: "GPU 模型加载或最小推理没有成功完成",
};

const ASR_GPU_FAILURE_ACTIONS: Record<AsrFailureCategory, string> = {
  no_nvidia_gpu: "确认机器确有 NVIDIA GPU 且 nvidia-smi 可用，或运行 bilibili-mcp setup --asr --asr-device cpu",
  cuda_runtime_missing: "按官方 GPU 说明安装与受控运行时兼容的 CUDA 12、cuBLAS 和 cuDNN 9，让启动 MCP 的同一环境可以加载它们，然后重启 MCP 客户端并重跑 setup：https://github.com/SYSTRAN/faster-whisper#gpu",
  runtime_version_mismatch: "升级 NVIDIA 驱动和兼容的 CUDA 12 组件，重启 MCP 客户端后重跑 setup；setup 会重新固定 Python 运行时版本",
  model_probe_failed: "可运行 bilibili-mcp setup --asr --asr-device cpu，并携带 doctor --json 的脱敏类别报告问题",
};

function explainAsrFailure(
  category: AsrFailureCategory,
  device: "cpu" | "cuda",
): string {
  if (device === "cuda") return ASR_GPU_FAILURE_EXPLANATIONS[category];
  if (category === "runtime_version_mismatch") {
    return "受控 ASR Python 运行时版本不匹配";
  }
  return "CPU 模型加载或最小推理没有成功完成";
}

function actionForAsrFailure(
  category: AsrFailureCategory,
  device: "cpu" | "cuda",
): string {
  if (device === "cuda") return ASR_GPU_FAILURE_ACTIONS[category];
  return "重新运行 setup；若仍失败，请携带 doctor --json 的脱敏类别报告问题";
}

function reportAsrSetupResult(
  result: AsrSetupResult,
  requestedDevice: AsrDevicePreference,
): boolean {
  if (result.success) {
    const profile = result.executionProfile === undefined
      ? "设备就绪"
      : result.executionProfile.device === "cuda"
        ? "CUDA Float16"
        : "CPU INT8";
    console.log(`✅ ASR 模型安装成功并通过 ${profile} 验证。`);
    if (result.failureCategory !== undefined) {
      console.log(
        `   GPU 未启用：${explainAsrFailure(result.failureCategory, "cuda")}（${result.failureCategory}）。`,
      );
      console.log("   已验证 CPU INT8，可以继续使用 ASR；也可以修复 GPU 环境后重新运行 setup。");
      console.log(`   若要启用 GPU：${actionForAsrFailure(result.failureCategory, "cuda")}。`);
      console.log("   bilibili-mcp 不会自动安装或修改 NVIDIA 驱动、CUDA、cuBLAS、cuDNN、PATH 或 LD_LIBRARY_PATH。");
    }
    console.log("   管理路径：~/.bilibili-mcp/asr/");
    console.log("   运行 bilibili-mcp doctor --json 可查看 ASR 状态。");
    return true;
  }

  console.error(`❌ ASR 安装失败：${redactSecrets(result.error) ?? "未知错误"}`);
  if (result.failureCategory !== undefined) {
    if (result.gpuFailureCategory !== undefined) {
      console.log(
        `   GPU 验证失败：${explainAsrFailure(result.gpuFailureCategory, "cuda")}（${result.gpuFailureCategory}）。`,
      );
      console.log(
        `   CPU 回退验证也失败：${explainAsrFailure(result.failureCategory, "cpu")}（${result.failureCategory}）。`,
      );
      console.log(`   GPU 处理方法：${actionForAsrFailure(result.gpuFailureCategory, "cuda")}。`);
      console.log(`   CPU 处理方法：${actionForAsrFailure(result.failureCategory, "cpu")}。`);
    } else {
      const failureDevice = result.failureDevice ?? (requestedDevice === "cpu" ? "cpu" : "cuda");
      const label = failureDevice === "cuda" ? "GPU" : "CPU";
      console.log(
        `   ${label} 验证失败：${explainAsrFailure(result.failureCategory, failureDevice)}（${result.failureCategory}）。`,
      );
      console.log(`   处理方法：${actionForAsrFailure(result.failureCategory, failureDevice)}。`);
    }
    console.log("   bilibili-mcp 不会自动安装或修改 NVIDIA 驱动、CUDA、cuBLAS、cuDNN、PATH 或 LD_LIBRARY_PATH。");
    if (requestedDevice === "cuda") {
      console.log("   你选择了 cuda，因此没有回退到 CPU；已有已验证配置（如有）保持不变。");
      console.log("   修复 GPU 后运行 bilibili-mcp setup --asr --asr-device cuda，或改用 --asr-device cpu。");
    }
  } else {
    console.log("   解决上述问题后，可重新运行 bilibili-mcp setup --asr。");
  }
  return false;
}

// Version info
import fs from "fs";
const packageJson = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

async function askVisible(question: string, signal?: AbortSignal): Promise<string> {
  const readline = await import("readline");
  throwIfAborted(signal);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  return new Promise<string>((resolve, reject) => {
    const abort = () => { rl.close(); reject(createAbortError()); };
    signal?.addEventListener("abort", abort, { once: true });
    rl.once("SIGINT", () => { process.emit("SIGINT"); abort(); });
    rl.once("close", () => {
      signal?.removeEventListener("abort", abort);
      reject(createAbortError());
    });
    rl.question(question, (answer) => {
      resolve(answer.trim());
      rl.close();
    });
  });
}

type SecretPrompt = (question: string, signal?: AbortSignal) => Promise<string>;

class ManualCredentialError extends Error {}

function displayCredentialFields(fields: readonly CredentialField[]): string {
  return fields.map((field) => credentialFieldLabels[field]).join("、");
}

async function readManualCredentials(askSecret?: SecretPrompt, signal?: AbortSignal): Promise<BilibiliCredentials> {
  console.log("1. 在浏览器打开 bilibili.com 并登录。");
  console.log("2. 按 F12 打开开发者工具，切到「网络 (Network)」，选一个请求，复制请求头里的 Cookie，或右键选择「复制为 cURL」。");
  console.log("3. 在下方粘贴后按 Enter。输入不会回显。如果仍在等待，再按一次 Enter，用空行结束。");

  const read = async (question: string, field: CredentialField) => {
    throwIfAborted(signal);
    const result = askSecret
      ? parseCredentialPaste(await askSecret(question, signal), field)
      : await readHiddenCredentialPaste(question, field, signal);
    throwIfAborted(signal);
    if (result.kind !== "error") return result.fields;
    if (result.reason === "invalid-fields") {
      throw new ManualCredentialError("以下字段无效：" + displayCredentialFields(result.invalid) + "。");
    }
    const messages = {
      "too-large": "粘贴内容超过 64 KiB，请只复制 Cookie 或单个 cURL 请求。",
      "invalid-json": "JSON 格式不完整或无效。",
      "empty": "输入为空。",
      "unrecognized": "没有识别到所需的 Cookie 字段。",
      "not-text": "未收到可解析的文本。",
    };
    throw new ManualCredentialError(messages[result.reason]);
  };

  let fields = await read("粘贴 Cookie、cURL、JSON 或单独的 SESSDATA：", "sessdata");
  for (;;) {
    const { sessdata, bili_jct, dedeuserid } = fields;
    if (sessdata !== undefined && bili_jct !== undefined && dedeuserid !== undefined) {
      return { sessdata, bili_jct, dedeuserid, expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 };
    }
    const recognized = credentialFields.filter((field) => fields[field] !== undefined);
    const missing = credentialFields.filter((field) => fields[field] === undefined);
    console.log("已识别：" + displayCredentialFields(recognized) + "。还缺：" + displayCredentialFields(missing) + "。");
    const field = missing[0];
    const additional = await read(credentialFieldLabels[field] + "（也可粘贴整段）：", field);
    if (!missing.some((name) => additional[name] !== undefined)) {
      throw new ManualCredentialError("仍然缺少 " + displayCredentialFields(missing) + "。");
    }
    fields = { ...fields, ...additional };
  }
}

export function parseModelChoice(input: string): AsrModelKey | null {
  const trimmed = input.trim().toLowerCase();
  if (trimmed === "") return "small"; // Enter defaults to recommended

  // Numeric choice
  if (trimmed === "1" || trimmed === "tiny") return "tiny";
  if (trimmed === "2" || trimmed === "base") return "base";
  if (trimmed === "3" || trimmed === "small") return "small";

  return null; // invalid, re-prompt
}

export function parseDeviceChoice(input: string): AsrDevicePreference | null {
  const normalized = input.trim().toLowerCase();
  if (normalized === "") return "auto";
  return resolveDevicePreference(normalized) ?? null;
}

// Start MCP server
async function startServer() {
  const transport = new BoundedStdioServerTransport();
  await server.connect(transport);
  console.error("Bilibili MCP server running on stdio");
}

export async function configureCredentials(
  askHiddenFn?: SecretPrompt,
): Promise<boolean> {
  console.log(`也可以通过 ${CREDENTIAL_SETUP_COMMAND} 扫码登录（推荐）。`);
  let credentials: BilibiliCredentials;
  try {
    credentials = await readManualCredentials(askHiddenFn);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      console.log("操作已取消。");
      process.exitCode = 130;
    } else {
      const reason = error instanceof ManualCredentialError ? error.message : "读取凭证失败。";
      console.error("配置未保存。" + reason + "已有凭据保留。");
      process.exitCode = 1;
    }
    return false;
  }

  try {
    credentialManager.saveToFile(credentials);
    credentialManager.setCredentials(credentials);

    const { GLOBAL_CONFIG_FILE } = await import("./utils/credentials.js");

    console.log("");
    console.log("✅ 凭证配置成功，已永久保存至：");
    console.log(`   ${GLOBAL_CONFIG_FILE}`);
    console.log("");
    console.log(CREDENTIAL_RELOAD_ZH);
    return true;
  } catch {
    console.error("配置失败，无法保存凭证。已有凭据保留。");
    process.exit(1);
  }
}

// Check config status
function checkConfig() {
  const creds = credentialManager.getCredentials();
  if (creds) {
    console.log("配置状态：已配置");
    console.log("");
    console.log("凭证已加载。不会显示任何 Cookie 字段值。");
    if (credentialManager.isExpiringSoon()) {
      console.warn("警告：凭证将在7天内过期");
      console.log(`推荐扫码更新凭据：${CREDENTIAL_SETUP_COMMAND}`);
      console.log(CREDENTIAL_RELOAD_ZH);
    }
  } else {
    console.log("配置状态：未配置");
    console.log("");
    console.log(`运行 ${CREDENTIAL_SETUP_COMMAND}。${CREDENTIAL_SETUP_ZH}`);
    console.log(CREDENTIAL_RELOAD_ZH);
    console.log("也可以通过环境变量或 .env 文件提供凭据。");
  }
}

async function checkUpdate() {
  const result = await buildPackageUpdateInfo();

  console.log(`Package: ${result.package_name}`);
  console.log(`Current version: ${result.current_version}`);
  console.log(
    `Latest version: ${result.latest_version ?? "unknown"}`,
  );
  console.log(
    `Update available: ${
      result.update_available === null
        ? "unknown"
        : result.update_available
          ? "yes"
          : "no"
    }`,
  );
  console.log("");
  console.log("Recommended MCP config:");
  console.log(`  command: ${result.recommended_mcp_config.command}`);
  console.log(
    `  args: ${JSON.stringify(result.recommended_mcp_config.args)}`,
  );
  console.log("");
  console.log("Manual update commands:");
  console.log(`  ${result.update_commands.global_update}`);
  console.log(`  ${result.update_commands.npx_setup}（${CREDENTIAL_SETUP_ZH}）`);
  console.log(`  ${result.update_commands.npx_check}`);
  console.log(CREDENTIAL_RELOAD_ZH);
}

export interface DoctorStatus {
  package_name: string;
  version: string;
  runtime: {
    node: string;
    platform: string;
    arch: string;
  };
  credentials: {
    configured: boolean;
    source: "env" | "global_config" | "none";
    loadable: boolean;
    shadowed_sources: ("env" | "global_config")[];
  };
  asr: LocalAsrSummary & { preset?: AsrPreset };
  status: "locally_ready" | "needs_credentials";
  next_steps: string[];
}

export function buildDoctorStatus(
  readAsrStateFn: typeof readAsrState = readAsrState,
  asrPaths = deriveAsrPaths(),
): DoctorStatus {
  const source = credentialManager.getCredentialSource();
  const configured = source !== "none";
  const creds = configured ? credentialManager.getCredentials() : null;
  const loadable = creds !== null;
  const isReady = configured && loadable;
  const shadowedSources = credentialManager.getShadowedSources();
  const preset = readPreset(asrPaths);

  const asrSummary = activeAsrSummary(readAsrStateFn, asrPaths);
  const nextSteps = isReady
    ? []
    : [
        "Run: npx -y @xzxzzx/bilibili-mcp@latest setup",
        "Then run: npx -y @xzxzzx/bilibili-mcp@latest check",
      ];
  if (asrSummary.retired_provider === "funasr") {
    nextSteps.push(RETIRED_FUNASR_GUIDANCE_EN, RETIRED_FUNASR_GUIDANCE_ZH);
  }

  return {
    package_name: "@xzxzzx/bilibili-mcp",
    version: packageJson.version,
    runtime: {
      node: process.version,
      platform: os.platform(),
      arch: os.arch(),
    },
    credentials: {
      configured,
      source,
      loadable,
      shadowed_sources: shadowedSources,
    },
    asr: { ...asrSummary, ...(preset !== "on-demand" && { preset }) },
    status: isReady ? "locally_ready" : "needs_credentials",
    next_steps: nextSteps,
  };
}

export function doctorCommand(
  json: boolean,
  statusBuilder: () => DoctorStatus = buildDoctorStatus,
) {
  try {
    const status = statusBuilder();
    if (json) {
      console.log(JSON.stringify(status));
    } else {
      console.log(`Package: ${status.package_name}`);
      console.log(`Version: ${status.version}`);
      console.log(
        `Runtime: Node ${status.runtime.node} / ${status.runtime.platform} / ${status.runtime.arch}`,
      );
      console.log(`Credentials configured: ${status.credentials.configured}`);
      console.log(`Credential source: ${status.credentials.source}`);
      if (status.credentials.shadowed_sources.length > 0) {
        console.log(
          `凭证警告：${status.credentials.source} 来源遮蔽了 ${status.credentials.shadowed_sources.join(", ")} 中的登录；` +
            "若重新登录后仍提示凭证失效，请检查环境变量或项目 .env 中的旧 Cookie。",
        );
      }
      console.log(`Credentials loadable: ${status.credentials.loadable}`);
      console.log(`ASR: ${status.asr.status}`);
      if (status.asr.model) {
        console.log(`ASR model: ${status.asr.model}`);
      }
      console.log(`ASR device readiness: ${status.asr.device_readiness}`);
      if (status.asr.device && status.asr.compute_type) {
        console.log(`ASR execution profile: ${status.asr.device}/${status.asr.compute_type}`);
      }
      if (status.asr.migration_status) {
        console.log(`ASR migration status: ${status.asr.migration_status}`);
      }
      if (status.asr.failure_category) {
        console.log(`ASR failure category: ${status.asr.failure_category}`);
      }
      console.log(`Status: ${status.status}`);
      if (status.next_steps.length > 0) {
        console.log("Next steps:");
        for (const step of status.next_steps) {
          console.log(`  ${step}`);
        }
      }
    }

    if (status.status === "needs_credentials") {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("Doctor internal error:", redactSecrets(error));
    process.exitCode = 2;
  }
}

export interface SetupCredentialsOptions {
  /** 非交互模式：绝不提示，也绝不从 stdin/argv 读取凭据值 */
  nonInteractive?: boolean;
  asr?: boolean;
  /** 允许列表内的 ASR 模型（仅非交互模式可用） */
  asrModel?: AsrModelKey;
  asrDevice?: AsrDevicePreference;
}

export async function setupAuthentication(
  ask: (question: string, signal?: AbortSignal) => Promise<string> = askVisible,
  verify: typeof checkLoginStatus = checkLoginStatus,
  acquireQr: typeof loginWithQr = loginWithQr,
  askSecret: SecretPrompt | undefined = ask === askVisible ? undefined : ask,
): Promise<boolean> {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  const prompt = async (question: string) => {
    throwIfAborted(signal);
    const answer = await ask(question, signal);
    throwIfAborted(signal);
    return answer.trim().toLowerCase();
  };
  try {
    const existing = credentialManager.getCredentials();
    if (existing) {
      while (true) {
        let valid: boolean;
        try {
          valid = (await verify(existing, signal)).isLogin;
          throwIfAborted(signal);
        } catch (error) {
          throwIfAborted(signal);
          if (error instanceof BilibiliAPIError && error.code === "COOKIE_EXPIRED") {
            valid = false;
          } else {
            console.error("暂时无法验证已有凭证；不会视为失效或覆盖。");
            if (await prompt("输入 r 重试，Enter 退出：") === "r") continue;
            return false;
          }
        }
        if (valid) {
          console.log(`已有凭证验证有效。来源：${credentialManager.getCredentialSource()}`);
          let choice: string;
          do { choice = await prompt("1. 继续（默认） / 2. 重新登录："); }
          while (!["", "1", "2"].includes(choice));
          if (choice !== "2") return true;
        }
        break;
      }
    }
    const envOverrides = credentialManager.getCredentialSource() === "env";
    if (envOverrides) {
      console.log("当前环境变量会覆盖保存的登录结果；不会修改环境变量。");
      if (await prompt("输入 y 继续，Enter 退出：") !== "y") return false;
    }
    let method: string;
    do { method = await prompt("1. 扫码登录（推荐，默认；使用手机 B站 App） / 2. 手动 Cookie："); }
    while (!["", "1", "2"].includes(method));
    while (true) {
      let failure = "读取凭证失败。";
      try {
        const candidate = method === "2" ? await readManualCredentials(askSecret, signal) : await acquireQr(signal);
        throwIfAborted(signal);
        failure = "暂时无法完成登录验证。";
        const result = await verify(candidate, signal);
        throwIfAborted(signal);
        if (!result.isLogin) throw new ManualCredentialError("Bilibili 未接受这组登录凭证。");
        failure = "无法保存新凭证。";
        credentialManager.saveToFile(candidate);
        if (!envOverrides) credentialManager.setCredentials(candidate);
        console.log(envOverrides
          ? "登录凭证已验证并保存；当前仍使用环境变量凭证。"
          : "登录完成，凭证已验证并保存。");
        console.log(CREDENTIAL_RELOAD_ZH);
        return true;
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (method === "2") {
          const reason = error instanceof ManualCredentialError ? error.message : failure;
          console.error(reason + "已有凭证保持不变。");
          const recovery = await prompt("r. 重新粘贴 / q. 改用扫码登录 / Enter. 退出：");
          if (recovery === "r") continue;
          if (recovery === "q") { method = "1"; continue; }
          process.exitCode = 1;
          return false;
        }
        console.error(error instanceof QrLoginError ? error.message : "新凭证验证或保存失败；已有凭证保持不变。");
        const recovery = await prompt("r. 重新生成二维码 / m. 手动 Cookie / Enter. 退出：");
        if (recovery === "r") continue;
        if (recovery === "m") { method = "2"; continue; }
        return false;
      }
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      process.exitCode = 130;
      console.log("登录已取消；已有凭证保持不变。");
    } else {
      process.exitCode = 1;
      console.error("登录验证或保存失败；已有凭证保持不变。请重新运行 setup。");
    }
    return false;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

export async function setupCredentials(
  configure?: () => Promise<boolean | void>,
  runAsr: (modelKey: AsrModelKey, devicePreference: AsrDevicePreference, repair?: boolean, profile?: "mandarin") => Promise<AsrSetupResult> = async () => ({ success: false, error: "installer not injected" }),
  askMenu: (question: string) => Promise<string> = askVisible,
  options: SetupCredentialsOptions = {},
) {
  if (options.asrModel !== undefined && !options.nonInteractive) {
    console.error("Error: --asr-model requires --non-interactive.");
    console.error(
      "Run: bilibili-mcp setup --non-interactive --asr-model <tiny|base|small>",
    );
    process.exitCode = 1;
    return;
  }
  if (options.nonInteractive && options.asrDevice !== undefined && options.asrModel === undefined) {
    console.error("Error: --asr-device requires --asr-model.");
    process.exitCode = 1;
    return;
  }
  if (options.asr && options.nonInteractive && options.asrModel === undefined) {
    console.error("非交互式 ASR 配置需要 --asr-model <tiny|base|small>。");
    process.exitCode = 1;
    return;
  }
  const devicePreference = options.asrDevice ?? "auto";

  if (options.nonInteractive) {
    if (!options.asr) {
      const source = credentialManager.getCredentialSource();
      const creds = credentialManager.getCredentials();
      if (source === "none" || creds === null) {
        console.error(
          "Error: setup --non-interactive requires loadable credentials from environment variables or the global config file.",
        );
        console.error(
          "Set BILIBILI_SESSDATA, BILIBILI_BILI_JCT, and BILIBILI_DEDEUSERID, or run 'bilibili-mcp setup' once interactively.",
        );
        process.exitCode = 1;
        return;
      }
      console.log(
        "Credentials are loadable; non-interactive setup proceeds without prompting.",
      );
    }
    if (options.asrModel === undefined) {
      console.log("No --asr-model given; setup complete without ASR installation.");
      return;
    }
    const result = await runAsr(options.asrModel, devicePreference);
    if (!reportAsrSetupResult(result, devicePreference)) {
      process.exitCode = 1;
    }
    return;
  }

  if (!process.stdin.isTTY) {
    console.error(
      "Error: setup requires an interactive terminal (TTY).",
    );
    console.error(
      "For non-interactive local status, use: npx -y @xzxzzx/bilibili-mcp@latest doctor --json",
    );
    console.error(options.asr
      ? "非交互式配置可运行 bilibili-mcp setup --asr --non-interactive --asr-model small"
      : "To configure credentials interactively, run: npx -y @xzxzzx/bilibili-mcp@latest setup");
    process.exitCode = 1;
    return;
  }

  if (!options.asr) {
    const configured = await (configure ? configure() : setupAuthentication(askMenu));
    if (configured === false) {
      if (process.exitCode !== 130) process.exitCode = 1;
      return;
    }
  }

  const asrState = activeAsrSummary();
  const reuseAsr = asrState.status === "ready" && asrState.device_readiness === "ready";
  console.log("");
  if (reuseAsr) {
    console.log(`ASR 已安装并就绪：${asrState.model} / ${asrState.device ?? "本机服务"} / ${asrState.compute_type ?? "用户环境"}`);
    console.log("保留或验证当前模型无需重装。选择新安装会重建运行环境，可能下载权重。");
  } else {
    if (!options.asr) {
      console.log("ASR 语音识别（可选）：安装本地 faster-whisper 模型，");
      console.log("用于后续在没有 CC/AI 字幕时提供本地语音识别。setup 会用程序生成的短 WAV 验证设备，不访问 Bilibili。");
    }
    if (asrState.retired_provider === "funasr") {
      console.log(RETIRED_FUNASR_GUIDANCE_ZH);
      console.log(RETIRED_FUNASR_GUIDANCE_EN);
    } else if (asrState.status !== "not_installed") {
      console.log("检测到已有 ASR，但安装不完整或设备尚未验证，需要修复或重新验证。");
    }
  }

  if (!options.asr) {
    const answer = await askMenu(reuseAsr ? "是否重新配置 ASR？[y/N] "
      : asrState.status === "not_installed" ? "是否现在安装？[y/N] " : "是否修复或重新验证 ASR？[y/N] ");
    if (answer.toLowerCase() !== "y" && answer.toLowerCase() !== "yes") {
      console.log(reuseAsr ? "继续使用现有 ASR，无需重新安装。"
        : "已跳过 ASR 安装或修复。稍后可重新运行 setup --asr。");
      return;
    }
  }

  console.log("");
  const recommendation = await recommendAsr(asrState, options.asrDevice);
  console.log("请选择模型，或输入 q 退出。以下选项自动识别语言。");
  for (let i = 0; i < ASR_MODEL_SPECS.length; i++) {
    const spec = ASR_MODEL_SPECS[i];
    const marker = spec.key === recommendation.choice ? " [推荐]" : "";
    console.log(
      `  ${i + 1}. ${spec.key}（约 ${spec.approximateMB} MB）${marker} — ${ASR_MODEL_TIER_DESCRIPTIONS[spec.key]}`,
    );
  }

  if (supportsMandarin) console.log("  zh. small 中文分段，Windows x64，默认 CPU，独立 Python 约 22 MB，另需运行库和模型。");
  console.log(`  p. 转录模式（当前 ${readPreset()}，默认按需转录）· a. 高级设置 · m. 管理模型、导入或测试 · q. 退出`);
  let profile: "mandarin" | undefined;
  let repair = false;
  let modelKey: AsrModelKey | null = null;
  while (modelKey === null) {
    const choice = (await askMenu("> ")).trim().toLowerCase() || recommendation.choice;
    if (choice === "q" || (choice === "keep" && reuseAsr)) return;
    if (choice === "a") {
      console.log("高级设置可输入 m 查看导入、试跑、本机服务和修复。");
      console.log("用 setup --asr --asr-device cpu 指定 CPU，auto 先验证已有加速，再回退到 CPU。不会安装显卡依赖。");
      if (asrState.device === "cuda") console.log("已验证的 GPU 也可用 --asr-device cuda 指定。");
      continue;
    }
    if (supportsMandarin && choice === "zh") {
      modelKey = "small";
      profile = "mandarin";
      break;
    }
    if (choice === "p" || choice === "m" || (choice === "reuse" && recommendation.reuse)) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      try {
        if (choice === "p") {
          await choosePreset(askMenu);
          return;
        }
        if (choice === "reuse" && recommendation.reuse) {
          await reuseModel(recommendation.reuse, askMenu, controller.signal);
          return;
        }
        const requested = await manageAsr(askMenu, devicePreference, controller.signal);
        if (!requested) return;
        modelKey = requested;
        profile = readAsrState(deriveAsrPaths().stateFile).profile;
        repair = true;
        break;
      } catch {
        console.error(controller.signal.aborted ? "已取消本机转录操作。" : "操作未完成。请检查目录、模型格式和设备，再运行 setup --asr 管理或修复。");
        process.exitCode = controller.signal.aborted ? 130 : 1;
        return;
      } finally {
        process.removeListener("SIGINT", cancel);
      }
    }
    modelKey = parseModelChoice(choice);
    if (modelKey === null) {
      console.log("无效选择，请输入 1/2/3、模型名称、m 管理或 q 退出。");
    }
  }

  const spec = resolveModelSpec(modelKey);
  console.log(`已选择：${spec.key}（约 ${spec.approximateMB} MB）`);
  const device = profile && options.asrDevice === undefined ? "cpu" : devicePreference;
  const install = (choice: AsrDevicePreference) => profile ? runAsr(spec.key, choice, repair, profile)
    : repair ? runAsr(spec.key, choice, true) : runAsr(spec.key, choice);
  const result = await install(device);
  if (reportAsrSetupResult(result, device)) return;
  if (device === "cuda" && result.failureCategory && result.allowFallback !== false &&
      /^y(es)?$/i.test((await askMenu("改为 CPU 重试安装并验证？可能重新下载运行库。[y/N] ")).trim()) &&
      reportAsrSetupResult(await install("cpu"), "cpu")) return;
  process.exitCode = 1;
}

async function runAsrSetup(
  modelKey: AsrModelKey,
  devicePreference: AsrDevicePreference,
  interactive: boolean,
  repair = false,
  profile?: "mandarin",
): Promise<AsrSetupResult> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    if (interactive) {
      const preflight = await runAsrPreflight({ modelKey, profile, repair, signal: controller.signal });
      if (!preflight.ok) return { success: false, error: `${preflight.reason} ${preflight.suggestion}` };
      if (profile) console.log(`安装预检需要约 ${Math.ceil(preflight.requiredBytes / 1048576)} MiB 磁盘空间，当前可用 ${Math.floor(preflight.availableBytes / 1048576)} MiB。`);
    }
    return await runAsrInstallation({
      modelKey, devicePreference, repair, profile, signal: controller.signal,
      onStage: (stage) => console.log(`  ${stage}`),
    });
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

export function createCli() {
  const cli = new Command()
    .name("bilibili-mcp")
    .version(packageJson.version, "-V, --version")
    .description("Bilibili MCP 工具 - 视频和评论总结")
    .option("-v", "输出版本号");

  cli.on("option:v", () => {
    console.log(packageJson.version);
    process.exit(0);
  });

  cli.action(startServer);

  cli
    .command("config")
    .description("手动配置 Bilibili 凭证（推荐用 setup 扫码登录）")
    .action(async () => {
      await configureCredentials();
    });

  cli
    .command("check")
    .description("检查配置状态")
    .action(checkConfig);

  cli
    .command("check-update")
    .description("检查 npm 最新版本")
    .action(() => checkUpdate());

  cli
    .command("setup")
    .description("配置 Bilibili 凭证和可选 ASR（交互式需要终端，--non-interactive 供自动化使用）")
    .option("--asr", "跳过登录，直接安装、修复或重新配置本地 ASR")
    .option("--non-interactive", "非交互模式（与 --asr 同用时需指定 --asr-model）")
    .option("--asr-model <tiny|base|small>", "非交互模式下的 ASR 模型（需与 --non-interactive 同用）")
    .option("--asr-device <auto|cpu|cuda>", "ASR 设备偏好（中文分段默认 cpu，其他默认 auto，非交互模式下需指定 --asr-model）")
    .action(async (cmdOptions: { asr?: boolean; nonInteractive?: boolean; asrModel?: string; asrDevice?: string }) => {
      const options: SetupCredentialsOptions = {
        asr: cmdOptions.asr,
        nonInteractive: Boolean(cmdOptions.nonInteractive),
      };
      if (cmdOptions.asrModel !== undefined) {
        const key = cmdOptions.asrModel.trim().toLowerCase();
        const model = ASR_MODEL_SPECS.find((spec) => spec.key === key);
        if (model === undefined) {
          console.error("Error: --asr-model must be one of: tiny, base, small");
          process.exitCode = 1;
          return;
        }
        options.asrModel = model.key;
      }
      if (cmdOptions.asrDevice !== undefined) {
        const devicePreference = resolveDevicePreference(cmdOptions.asrDevice.trim().toLowerCase());
        if (devicePreference === undefined) {
          console.error("Error: --asr-device must be one of: auto, cpu, cuda");
          process.exitCode = 1;
          return;
        }
        options.asrDevice = devicePreference;
      }
      await setupCredentials(
        undefined,
        (modelKey, devicePreference, repair, profile) => runAsrSetup(modelKey, devicePreference, !options.nonInteractive, repair, profile),
        askVisible,
        options,
      );
    });

  cli
    .command("version")
    .description("输出版本号")
    .action(() => console.log(packageJson.version));

  cli
    .command("doctor")
    .description("本地状态检查（Agent 可用 --json）")
    .option("--json", "输出 JSON 格式")
    .action((options: { json?: boolean }) => doctorCommand(Boolean(options.json)));

  return cli;
}

// Main entry point
async function main() {
  const cli = createCli();
  await cli.parseAsync(process.argv);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    if (error instanceof Error && error.name === "AbortError") {
      console.log("操作已取消。");
      process.exit(130);
    }
    console.error("Fatal error in main():", redactSecrets(error));
    process.exit(1);
  });
}
