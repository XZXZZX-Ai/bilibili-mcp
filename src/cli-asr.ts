import { connectNano, discoverModels, importModel, removeManagedModel, testProvider, unlinkProvider } from "./asr/management.js";
import { activeAsrSummary } from "./asr/provider.js";
import { hasRuntime } from "./asr/selection.js";
import { deriveAsrPaths, readAsrState, type AsrDevicePreference, type AsrModelKey } from "./asr/state.js";

export async function manageAsr(
  ask: (question: string) => Promise<string>,
  preference: AsrDevicePreference,
): Promise<AsrModelKey | undefined> {
  const paths = deriveAsrPaths();
  const current = activeAsrSummary();
  const managed = readAsrState(paths.stateFile);
  console.log(`当前模型 ${current.model ?? "无"} / ${current.device ?? "未验证"} / ${current.status}`);
  if (current.provider === "funasr") console.log("用户环境，30 秒固定窗口，仅返回文本。解除关联将保留环境和权重。");
  else console.log(current.ownership === "imported" ? "用户导入，语音分段，移除只会解除关联。" : "项目托管，语音分段。");
  console.log("nano 连接现有 Fun-ASR-Nano-2512 环境（原始 model.pt）");
  console.log("find 自动发现 · import 导入目录 · managed 切回托管 · test 本地试跑 · doctor 诊断");
  console.log("repair 修复托管安装 · unlink 解除关联 · remove 移除托管权重 · 回车退出");
  const action = (await ask("管理操作 > ")).trim().toLowerCase();
  if (!action) return;
  if (action === "nano") {
    const python = (await ask("受信任的 Python 可执行文件绝对路径 > ")).trim();
    const directory = (await ask("原始模型目录绝对路径，不支持 ONNX > ")).trim();
    const device = preference === "auto" ? (await ask("选择已配置的设备 cpu 或 cuda > ")).trim() : preference;
    if (device !== "cpu" && device !== "cuda") return;
    if (await ask("试跑会执行该解释器及其已安装的包，不安装或升级。信任并继续请输入 y > ") !== "y") return;
    try {
      await connectNano({ kind: "funasr", python, directory, device });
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
    await removeManagedModel(managed.modelKey);
    console.log("已移除托管权重。");
    return;
  }
  if (action === "repair") {
    const model = managed.modelKey ?? "small";
    if (await ask(`重新安装托管 ${model} 并切换，可能下载运行库和权重。输入 y 确认 > `) === "y") return model;
    return;
  }
  if (action === "test" || action === "managed") {
    await testProvider(action === "managed");
    console.log(action === "managed" ? "验证通过，已切回托管模型。" : "本机推理测试通过。");
    return;
  }
  if (action === "find" || action === "import") {
    let directory: string;
    if (action === "find") {
      const matches = await discoverModels();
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
    if (install && await ask("需要安装本地运行库，无需下载权重。输入 y 确认 > ") !== "y") return;
    await importModel(directory, preference, install);
    console.log("已验证并切换到用户模型。可随时解除关联。");
    return;
  }
  throw new Error("未知管理操作。");
}
