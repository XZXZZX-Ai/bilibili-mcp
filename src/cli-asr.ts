import os from "node:os";
import { AsrReadinessError, detectedNvidia, runAsrPreflight, supportsMandarin } from "./asr/installer.js";
import { connectService, connectNano, discoverModels, importModel, removeManagedModel, testProvider, unlinkProvider } from "./asr/management.js";
import { activeAsrSummary } from "./asr/provider.js";
import { hasRuntime, readPreset, savePreset } from "./asr/selection.js";
import { deriveAsrPaths, readAsrState, type AsrDevicePreference, type AsrModelKey, type LocalAsrSummary } from "./asr/state.js";

export async function choosePreset(ask: (question: string) => Promise<string>) {
  console.log(`当前模式 ${readPreset()}，只影响 get_video_transcript。设置会保留到下一次更改。`);
  console.log("on-demand 按需转录（默认），仅在请求明确授权时识别。");
  console.log("smart 智能获取（推荐），先读字幕，仅在确认没有可用字幕时自动转录。");
  console.log("local-first 本地转录优先，有字幕也会先尝试本地识别。");
  const choice = (await ask("输入模式名称，回车保持不变 > ")).trim().toLowerCase();
  if (!choice) return;
  if (choice !== "on-demand" && choice !== "smart" && choice !== "local-first") throw new Error("未知模式。");
  if (choice !== "on-demand") {
    console.log("自动转录可能下载整段音频，交给当前或以后切换的本机模型或可信本机服务。");
    console.log("识别预算 120 秒，没有足够测速记录时，最多处理 120 秒音频。不会自动安装。");
    if ((await ask("确认开启自动转录请输入 y > ")).trim().toLowerCase() !== "y") return;
  }
  savePreset(choice);
  console.log(`已保存本机转录模式 ${choice}。`);
}

interface Reuse {
  device: AsrDevicePreference;
  source: "managed" | { directory: string; install: boolean };
}

export async function reuseModel(
  { source, device }: Reuse, ask: (question: string) => Promise<string>, signal?: AbortSignal,
) {
  const activate = (preference: AsrDevicePreference) => source === "managed"
    ? testProvider(true, signal, preference)
    : importModel(source.directory, preference, source.install, signal);
  try {
    await activate(device);
  } catch (error) {
    if (device !== "cuda" || !(error instanceof AsrReadinessError) || !error.allowFallback || signal?.aborted) throw error;
    if (!/^y(es)?$/i.test((await ask("CUDA 验证失败，改用 CPU 验证并切换？[y/N] ")).trim())) throw error;
    await activate("cpu");
  }
  console.log("已验证并切换到本机模型。");
}

function describeDevice(device: AsrDevicePreference) {
  if (device === "auto") return "尝试现有 GPU，失败后自动验证 CPU";
  return device === "cuda" ? "指定 CUDA，使用前验证" : "CPU INT8";
}

function explainCpu(verifiedGpu: boolean) {
  if (verifiedGpu || detectedNvidia()) {
    console.log("💡 已检测到 NVIDIA 显卡。轻量中文模型在 CPU 上也能高效运行，使用 CPU 可为其他任务保留显卡资源。" +
      (verifiedGpu ? "你也可以选择 GPU 加速。" : ""));
  }
}

export async function manageAsr(
  ask: (question: string) => Promise<string>,
  preference: AsrDevicePreference,
  signal?: AbortSignal,
): Promise<AsrModelKey | undefined> {
  const paths = deriveAsrPaths();
  const current = activeAsrSummary();
  const managed = readAsrState(paths.stateFile);
  console.log(`当前模型 ${current.model ?? "无"} / ${current.device ?? "未验证"} / ${current.status}`);
  if (current.provider === "local_service") console.log("用户本机服务，时间精度依响应而定。诊断只检查配置。");
  else if (current.provider === "funasr") console.log("用户环境，30 秒固定窗口，仅返回文本。解除关联将保留环境和权重。");
  else console.log(current.ownership === "imported" ? "用户导入，语音分段，移除只会解除关联。" : "项目托管，语音分段。");
  console.log("service 连接可信本机转录服务 · unlink 断开并保留服务");
  console.log("nano 连接现有 Fun-ASR-Nano-2512 环境（原始 model.pt）");
  console.log("find 自动发现 · import 导入目录 · managed 切回托管 · test 本地试跑 · doctor 诊断");
  console.log("repair 修复托管安装 · unlink 解除关联 · remove 移除托管权重 · 回车退出");
  const action = (await ask("管理操作 > ")).trim().toLowerCase();
  if (!action) return;
  if (action === "service") {
    console.log("仅限本机离线处理。服务自身可能将音频转发到外部，只有确认它不会转发才可连接。");
    const endpoint = (await ask("HTTP 地址和端口，例如 http://127.0.0.1:8080（也支持 localhost 和 [::1]） > ")).trim();
    const model = (await ask("服务中的模型标识，不得包含路径或密钥 > ")).trim();
    const useKey = await ask("使用专用环境变量 BILIBILI_ASR_SERVICE_KEY 鉴权？不要粘贴密钥。[y/N] ") === "y";
    const format = (await ask("响应格式 verbose_json（默认）或 json（纯文本结果） > ")).trim() || "verbose_json";
    if (format !== "verbose_json" && format !== "json") throw new Error("响应格式无效。");
    if (await ask("确认只在本机处理，同意发送一秒合成静音试跑并切换请输入 y > ") !== "y") return;
    try {
      await connectService({ kind: "service", endpoint, model, useKey, format }, signal);
    } catch (error) {
      console.error("连接失败。请检查回环地址、模型、鉴权及 /v1/audio/transcriptions 响应格式。");
      throw error;
    }
    console.log("本机服务试跑通过，已切换。");
    return;
  }
  if (action === "nano") {
    const python = (await ask("受信任的 Python 可执行文件绝对路径 > ")).trim();
    const directory = (await ask("原始模型目录绝对路径，不支持 ONNX > ")).trim();
    const device = preference === "auto" ? (await ask("选择已配置的设备 cpu 或 cuda > ")).trim() : preference;
    if (device !== "cpu" && device !== "cuda") return;
    if (await ask("试跑会执行该解释器及其已安装的包，不安装或升级。信任并继续请输入 y > ") !== "y") return;
    try {
      await connectNano({ kind: "funasr", python, directory, device }, signal);
    } catch (error) {
      console.error("请检查原始权重及 FunASR、PyTorch、PyAV、NumPy、设备兼容性和 4 GiB 进程上限。未自动修复。");
      throw error;
    }
    console.log("已连接本机 Nano，30 秒固定窗口，不支持精确定位。");
    return;
  }
  if (action === "doctor") {
    console.log(JSON.stringify(current));
    return;
  }
  if (action === "unlink") {
    unlinkProvider();
    console.log("已解除关联，用户文件保持不变。");
    return;
  }
  if (action === "remove") {
    if (!managed.modelKey) throw new Error("未找到可移除的托管模型。");
    const confirmation = await ask(`仅移除已验证的托管权重并保留运行环境，输入 ${managed.modelKey} 确认 > `);
    if (confirmation !== managed.modelKey) return;
    await removeManagedModel(managed.modelKey, signal);
    console.log("已移除托管权重。");
    return;
  }
  if (action === "repair") {
    const model = managed.modelKey ?? "small";
    if (await ask(`重新安装托管 ${model} 并切换，可能下载运行库和权重。输入 y 确认 > `) === "y") return model;
    return;
  }
  if (action === "managed") {
    const device = preference === "auto" ? managed.executionProfile?.device ?? "auto" : preference;
    await reuseModel({ source: "managed", device }, ask, signal);
    return;
  }
  if (action === "test") {
    await testProvider(false, signal);
    console.log("本机推理测试通过。");
    return;
  }
  if (action === "find" || action === "import") {
    let directory: string;
    if (action === "find") {
      const matches = await discoverModels(undefined, signal);
      if (!matches.length) {
        console.log("未找到可安全导入的兼容模型。不会跟随目录联接或符号链接，请用 import 指定实际目录。");
        return;
      }
      matches.forEach(({ model }, i) => console.log(`${i + 1}. ${model} · Hugging Face 本地缓存 · 无需下载权重`));
      const index = Number(await ask("选择序号以验证并切换，回车退出 > "));
      if (!index) return;
      directory = matches[index - 1]?.directory;
    } else {
      directory = (await ask("可信 faster-whisper 模型的绝对目录，验证后切换 > ")).trim();
    }
    if (!directory) return;
    const install = !hasRuntime(paths.venv);
    if (install && supportsMandarin) console.log("若缺少 Python，将额外下载约 22 MB 的独立 Python。");
    if (install && await ask("需要安装本地运行库，无需下载权重。输入 y 确认 > ") !== "y") return;
    await reuseModel({ source: { directory, install }, device: preference }, ask, signal);
    console.log("用户模型可随时解除关联。");
    return;
  }
  throw new Error("未知管理操作。");
}

export async function recommendAsr(current: LocalAsrSummary, requested?: AsrDevicePreference) {
  const ready = current.status === "ready" && current.device_readiness === "ready";
  const verifiedGpu = ready && current.device === "cuda" && current.model === "small";
  if (ready && (!requested || requested === "auto" || current.device === requested || current.ownership)) {
    if (current.ownership && requested && requested !== "auto" && current.device !== requested) {
      console.log("保留当前配置不会更改外部模型或服务的设备。可输入 m 重新连接，或选择托管模型应用设备偏好。");
    } else if (verifiedGpu) console.log("推荐保留 GPU。small 已通过 CUDA 验证，实测连续识别有收益，短音频可能受冷启动影响。");
    console.log("回车保留当前配置，无需下载。选择其他模型可重新配置。");
    return { choice: "keep" };
  }
  const available = Math.floor(os.freemem() / 1048576);
  console.log(`可用内存约 ${available} MiB，系统内存约 ${Math.floor(os.totalmem() / 1048576)} MiB。`);
  if (available < 1024) console.log("可用内存较少，建议先释放内存或考虑 tiny。");
  const paths = deriveAsrPaths();
  const managed = readAsrState(paths.stateFile);
  if (managed.kind === "ready" && managed.modelKey) {
    const device = requested ?? managed.executionProfile?.device ?? "auto";
    console.log(`推荐复用托管 ${managed.modelKey}，${describeDevice(device)}。回车校验并切换，无需下载。`);
    if (managed.profile && device === "cpu") explainCpu(verifiedGpu);
    return { choice: "reuse", reuse: { source: "managed" as const, device } };
  }
  const found = (await discoverModels()).at(-1);
  const install = !found || !hasRuntime(paths.venv);
  const profile = !found && supportsMandarin ? "mandarin" : undefined;
  const modelKey = found?.model ?? "small";
  const budget = install ? await runAsrPreflight({ modelKey, profile, runtimeOnly: !!found }) : undefined;
  if (budget && !budget.ok) {
    console.log(`${budget.reason} ${budget.suggestion} 回车跳过，也可以选择其他模型。`);
    return { choice: "q" };
  }
  const device: AsrDevicePreference = requested ?? (profile ? "cpu" : "auto");
  const deviceLabel = describeDevice(device);
  if (found) {
    console.log(`推荐复用已校验的 ${modelKey}，无需下载权重。自动识别语言，${deviceLabel}，原文件由你管理。`);
  } else {
    console.log(profile ? `推荐 Windows x64 中文分段 small，适合中文和中英混合课程，${deviceLabel}。`
      : `推荐 ${modelKey}，自动识别语言，${deviceLabel}。`);
    console.log(budget?.modelDownloadBytes ? `权重预计还需 ${(budget.modelDownloadBytes / 1e6).toFixed(1)} MB。`
      : "可复用已有权重或缓存，校验失败时需重新下载。");
  }
  if (budget) {
    const runtime = budget.portable ? "独立 Python 约 22 MB" : "使用本地 Python";
    console.log(`${runtime}，另需运行库，依赖下载量不固定。`);
    console.log(`磁盘预留约 ${Math.ceil(budget.requiredBytes / 1048576)} MiB，可用 ${Math.floor(budget.availableBytes / 1048576)} MiB。`);
  }
  if (found) {
    console.log("回车同意上述操作，验证设备后切换。");
    return { choice: "reuse", reuse: { source: { directory: found.directory, install }, device } };
  }
  if (profile && device === "cpu") explainCpu(false);
  console.log("回车接受推荐并安装。");
  return { choice: profile ? "zh" : modelKey };
}
