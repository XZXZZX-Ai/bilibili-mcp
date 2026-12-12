# Bilibili MCP

<p align="center">
  <a href="https://www.npmjs.com/package/@xzxzzx/bilibili-mcp"><img src="https://img.shields.io/npm/v/@xzxzzx/bilibili-mcp.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@xzxzzx/bilibili-mcp"><img src="https://img.shields.io/npm/dm/@xzxzzx/bilibili-mcp.svg" alt="npm downloads"></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="Apache-2.0 license"></a>
</p>

Bilibili MCP 是一个本地 MCP server，让 AI Agent 读取 Bilibili 内容。你可以读取字幕与评论、按主题搜索视频、按名称或关键词查找并了解 UP 主，也可以遍历自己账号的收藏夹。即使视频没有字幕，通过 `setup` 安装本地 ASR 模型后也能读到它的文字内容。

<p align="center">
  <a href="./README_EN.md">English</a> ·
  <a href="./docs/client-setup.md">客户端配置指南</a> ·
  <a href="./docs/tool-reference.md">工具参考</a> ·
  <a href="#本地-asr可选">本地 ASR（可选）</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/XZXZZX-Ai/bilibili-mcp/releases/latest">最新 Release</a>
</p>

<p align="center">
  <img src="./assets/readme/hero-overview.png" width="100%" alt="搜索到的视频经过本地 MCP server 处理，产出带时间点的字幕、章节、评论和收藏夹结果">
</p>

<p align="center"><sub>搜索候选 → 本地 MCP → 字幕定位 · 章节 · 评论 · 收藏夹</sub></p>

## 它能做什么

- **读字幕与评论**：读取字幕全文，或用关键词搜索原话——每条命中附带上下文、时间点和可直接跳转的 B 站时刻链接；阅读按热度（默认）或时间排序的评论与回复。热门模式优先保留含视频时间点的评论；时间模式保留最新主评论的上游顺序。
- **读单个视频**：查看标题、作者、播放量等元数据，以及分 P 结构和章节。
- **找到视频**：按主题搜索 B 站，得到按平台综合排序、带标题、UP 主、时长和 BVID 的候选列表。
- **找到 UP 主**：搜索 UP 主候选，确认你真正想了解的账号。
- **了解一个 UP 主**：查看他的主页概况、视频、合集、系列与动态，快速了解主要创作方向。
- **浏览收藏夹**：遍历当前登录账号创建、且 Bilibili 当前可见的全部收藏夹，逐页读取其中的视频。
- **本地自动语音识别（ASR）**。默认按需使用，支持复用已有模型。也可在本机开启智能模式，找不到可用字幕时再转录。见[本地 ASR](#本地-asr可选)。

## 快速开始

### 让 Agent 辅助安装（推荐）

把以下提示词完整复制给 Agent：它会完成自己擅长的事（确认客户端、写入 server 配置、检查登录状态），所有涉及 Cookie 的环节都会暂停，交由你本人在本地终端完成。

```text
请帮我安装 Bilibili MCP server：@xzxzzx/bilibili-mcp。

1. 先确认我当前使用的 MCP 客户端，无法确定时请询问我，不要猜测。
   同时运行 node --version 确认 Node.js 为 20 或更高；未安装或版本过低时，先引导我安装或升级。
2. 打开 https://github.com/XZXZZX-Ai/bilibili-mcp/blob/master/docs/client-setup.md，
   找到与当前客户端匹配的配置小节，添加本地 stdio server：
   - server 名称：bilibili-mcp
   - command：npx
   - args：["-y", "@xzxzzx/bilibili-mcp@latest"]
3. 不要要求、接收、收集或显示我的 Cookie 值，也不要自行将其写入聊天或客户端配置中。
4. 暂停并引导我本人在本地终端运行：
   npx -y @xzxzzx/bilibili-mcp@latest setup
   npx -y @xzxzzx/bilibili-mcp@latest check
   npx -y @xzxzzx/bilibili-mcp@latest doctor --json
   doctor --json 只检查本机配置状态，不能代替后面的实时登录验证。
   在登录方式菜单中，推荐回车选择扫码登录，并提醒我“请用手机 B站 App 扫码，在手机上确认登录”。无法扫码时选择手动 Cookie。
   二维码留在我的终端或本机浏览器预览中；不要把二维码、登录链接或 Cookie 收集到聊天中。
   setup 会询问是否安装可选的本地 ASR 模型，选否即可。自动化环境可用 setup --non-interactive（凭据来自已有的环境变量或全局配置，绝不提示、也绝不从 stdin/argv 读取凭据值）；加 --asr-model <tiny|base|small> 可同时安装指定模型，--asr-device <auto|cpu|cuda> 选择设备偏好（默认 auto）。
5. 首次添加或修改 MCP server 配置时，确认客户端已连接。以后用 setup 重登时，
   若 env 未遮蔽 global_config，新凭据会自动生效，无需重启客户端。
6. 调用 MCP 工具 check_bilibili_credentials，完成实时会话验证。
   只有 configured: true 且 logged_in: true 才报告成功。
   - configured: false 或 needs_credentials → 让我运行 npx -y @xzxzzx/bilibili-mcp@latest setup
   - shadowed_sources 包含 global_config → 让我更新或移除覆盖它的环境变量，重连后再检查
   - logged_in: false → 让我运行 npx -y @xzxzzx/bilibili-mcp@latest setup 扫码重登，再调用此工具
   - MCP server 不可用 → 检查客户端配置并重连
7. 验证成功后：调用一次 search_bilibili_videos（任选主题，如"离散数学"），
   能返回视频列表即说明 Agent 已可读取 Bilibili。
```

### 手动安装

**前置条件：**[Node.js](https://nodejs.org/) 20+

不想用 Agent 辅助时，按下面四步完成同样的流程：

1. **确认环境** — 在终端运行 `node --version` 和 `npx --version`，确保 Node.js 为 v20 或更高版本。
2. **添加服务** — 在 MCP 客户端中新增 stdio server：`command` 设为 `npx`，`args` 设为 `-y`, `@xzxzzx/bilibili-mcp@latest`。具体操作见[客户端配置指南](./docs/client-setup.md#客户端配置)。
3. **本地配置** — 在终端运行 `npx -y @xzxzzx/bilibili-mcp@latest setup` 配置凭证，再运行 `npx -y @xzxzzx/bilibili-mcp@latest check` 确认凭证已加载。`npx -y @xzxzzx/bilibili-mcp@latest doctor --json` 可获取不含秘密的本机配置状态。

   输入不回显，Cookie 只进入本地隐藏提示符，不要粘贴到 Agent 聊天或客户端配置里。凭证字段怎么找：见[从浏览器获取凭证字段](./docs/client-setup.md#从浏览器获取凭证字段)。`setup` 还会询问是否安装可选的本地 ASR 模型（默认否），见[本地 ASR（可选）](#本地-asr可选)。
4. **验证登录**。确认客户端已连接后，让 Agent 调用 `check_bilibili_credentials`，检查 `configured: true` 且 `logged_in: true`。`doctor --json` 执行本机就绪检查（Local Readiness Check），这一步由 MCP 工具执行实时会话验证（Live Session Verification）。验证成功后，再调用一次 `search_bilibili_videos`（任选主题），能返回视频列表即安装完成。

<p align="center">
  <img src="./assets/readme/install-flow.svg" width="100%" alt="安装流程：环境 → 接入 → 凭证 → 验证 → 成功，手动与 Agent 辅助安装共用同一骨架">
</p>

上图为首次安装流程，其中从浏览器获取字段是手动 Cookie 备选路径。日常用 `setup` 重登时，只要 `env` 未遮蔽 `global_config`，已连接的客户端会自动用上新凭据。凭证保存在 `~/.bilibili-mcp/config.json`（Windows：`%USERPROFILE%\.bilibili-mcp\config.json`），不保证操作系统级加密。登录失败时的排查路径见[客户端配置指南](./docs/client-setup.md#凭证配置与验证)。

### 扫码登录（推荐）

运行 `setup` 后，按回车选择扫码登录，用手机 **B站 App** 扫码并确认。扫码期间按 `b` 可在本机浏览器打开高清二维码，终端窗口太小时会自动打开。预览使用本地临时 HTML 和内联可缩放矢量图形（SVG），不开端口、不加载外部资源、不显示明文登录链接，扫码结束后自动清理。

无法扫码时，可在 `setup` 中选“手动 Cookie”，按三步指引在隐藏提示符粘贴整段 Cookie、多行 cURL、JSON 或单字段值。缺哪项就补哪项，失败时按 `r` 重试或按 `q` 切回扫码。旧脚本仍可使用 `config` 手动配置。操作步骤见[手动 Cookie 配置](./docs/client-setup.md#从浏览器获取凭证字段)。

## 使用示例

### 读取视频的字幕与评论

```text
读取 BV1Eb411u7Fw 的字幕，带时间戳返回；
再获取这个视频最热门的评论和回复。
```

Agent 返回带时间戳的字幕文本，以及热门评论与回复；含时间戳的评论会被优先保留。

### 按主题搜索视频

```text
搜索 B 站上关于"离散数学"的视频，按 B 站综合排序列出 5 个候选，
包含标题、UP 主、时长和 BVID；先不要读取字幕。
```

Agent 返回 5 个候选，各带标题、UP 主、时长和 BVID。选中候选后，把 BVID 直接交给转录、元数据、章节或评论工具。

### 快速了解一个 UP 主

```text
搜索“毕导THU”，列出 UP 主候选，等我确认正确账号后，
先查看他的主页概况，再分别查看最新视频、合集、系列和动态。
根据已经返回的内容概括主要创作方向，并推荐几条适合继续了解的视频；
先不要翻完所有页面，也不要读取字幕、评论或识别动态图片。
```

Agent 会先让你确认正确的 UP 主，再分批读取不同类型的内容。需要查看更多时，它会继续翻页；选中的视频还可以交给字幕、元数据、章节或评论工具深入查看。

### 在转录中定位原话和时刻

```text
读取 BV1Eb411u7Fw 的 P4 字幕，搜索"函数"，
返回命中上下文、时间点和可以直接打开的 B 站链接。
```

每条命中附带原文上下文、时间点和可直达的 B 站时刻链接。

> [!NOTE]
> **已验证的验收链路：**搜索视频 → 选择 `BV1Eb411u7Fw` 的 P4 → 在字幕中搜索 `函数` → 返回上下文与可直达的 [`?p=4&t=1.12`](https://www.bilibili.com/video/BV1Eb411u7Fw/?p=4&t=1.12) 证据链接。Bilibili 可能移除或变更该示例视频。

### 遍历全部收藏夹

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="收藏夹遍历流程：收藏夹 → 读一页 → next_cursor → 完成，分页循环直到 next_cursor 不再出现">
</p>

```text
遍历我当前登录账号创建且 Bilibili 当前可见的全部收藏夹。持续跟随
next_cursor 直到结束；按收藏夹列出成功读取的视频标题和 B 站视频 ID（BVID），
并报告 skipped_count。
```

每次 MCP 调用最多读取一个 20 条的上游页面；Agent 使用返回的 `next_cursor` 继续调用，直到该字段不再出现。最终按收藏夹输出成功读取的标题与 BVID 列表，以及被跳过的条目计数。

### 给没有字幕的视频做本地转录

```text
这个视频没有字幕。请调用 get_video_transcript 并把 fallback_to_asr 设为 true，
用本地 ASR 转录当前这一 P，返回带时间戳的文本。
```

若需要精确到一句话，先选支持语音分段的模型。例如，给上面的请求加 `start_seconds: 60` 和 `end_seconds: 90`，可以只识别这一段及少量前后文，返回当前分 P 的原始时间。结果中 `data_source: "asr"` 表示本地转录，`asr.timing` 说明可定位到什么程度。

### 怎样判断字幕能否引用

`get_video_info` 和 `get_video_transcript` 区分人工字幕（`subtitle`）和 B 站自动字幕（`ai_subtitle`）。默认先找简体中文，同语种优先人工字幕。`preferred_lang: "ai-zh"` 可优先选中文自动字幕，`exclude_ai_subtitles: true` 会先排除所有 `ai-*`。

缓存未命中时，人工字幕读一次，自动字幕读两次检查一致性。空轨、明显超长或不稳定的轨道会被跳过。看 `verification.status` 和 `limitations` 判断证据是否足够。`uncertain` 会保留原文，可能因为字幕太稀疏或时长不明。检查没有听音比对，`usable` 也可能有听错或离题的句子。引用前请打开时刻链接核对。`get_video_info` 找不到可用字幕时返回简介，从不启动语音识别。

## 本地 ASR（可选）

配置登录后，`setup` 会询问是否安装，直接回车即可跳过。单独配置可运行 `setup --asr`，无需登录。**以下为 Wave 3 分支功能**，从源码试用时，在项目目录构建并让客户端使用同一份 `dist/index.js`。

```bash
npm run build
node dist/cli.js setup --asr
node dist/cli.js doctor --json
```

先看回车会执行的操作和下载量。已有可用配置时会保留它，发现兼容模型时会优先建议复用。新装可按用途选择。

| 用途 | 选择 | 实际能力 |
|---|---|---|
| Windows x64 中文课或中英混讲 | `zh`，small 中文分段 | 默认用中央处理器（CPU）做 INT8 量化推理，约 486 MB 权重、约 22 MB 独立 Python，另需运行库 |
| 多语种、其他平台或较少内存 | `tiny` / `base` / `small` | 自动识别语言，权重约 78 / 148 / 486 MB。默认先验证现有 NVIDIA 图形处理器（GPU），再试 CPU |
| 已有模型或本机服务 | `m` 进入管理菜单 | 查找、导入、试跑、切回托管或解除关联。原文件由你管理 |

托管方案使用 faster-whisper。无需单独安装 FFmpeg，也不会改动系统 Python 或显卡驱动。可用 `--asr-device cpu` 跳过 GPU 推理验证。旧安装可在首次获准转录时验证设备并迁移。`doctor --json` 只读配置，`m` → `test` 才会真实试跑。

**何时开始转录**取决于 `setup --asr` → `p` 保存的模式。模式在更换模型后仍生效，MCP 工具不能替你更改。

- `on-demand`（默认）只在请求中明确允许时转录。`fallback_to_asr: true` 用于缺字幕，`force_asr: true` 直接使用本机识别结果。
- `smart` 先尝试字幕，确认没有可用字幕才自动转录。`local-first` 直接优先本机识别。两者都需输入 `y` 确认。没有足够测速记录时，自动处理最多 120 秒音频，识别阶段另限 120 秒。
- 省略两个参数即可沿用本机模式。单次禁用自动转录可传 `fallback_to_asr: false`。`force_asr: true` 优先级最高。凭证失效、请求报错、字幕存疑或搜索无匹配都不会触发智能回退。

**隐私与开销**。每次最多处理一个分 P，整 P 不超过 2 小时，音频最多 128 MiB，显式转录最长 30 分钟。Whisper 可按区间识别，两侧各多处理最多 5 秒，仍需下载整条音频。取消或结束时清理临时文件。Cookie 不传给媒体主机、识别子进程或本机服务。MCP 不安装或切换模型。

只连接你信任且完全离线的回环服务，它能收到音频。现有 Fun-ASR-Nano-2512 环境的接入仍属实验，固定窗口只能读文本。SenseVoice、按字节分段下载、自动听音核验和补写字幕均未启用。见[安装、导入与故障处理](./docs/client-setup.md#可选-asr-语音识别模型安装)和[工具参考](./docs/tool-reference.md)。

## 转录缓存、进度与风控

- 会话转录缓存仅存于进程内存，按凭证隔离，最多 32 条、8 MiB、30 分钟。模型、设备或来源变更会隔离结果。局部结果只供覆盖范围内的查询复用。缺字幕、简介和错误均不缓存，智能模式仍会检查字幕是否恢复。
- 模型上下文协议（MCP）客户端传入 `_meta.progressToken` 后可收到 `notifications/progress`。实际阶段取决于识别方式。进度不含原文、凭证和媒体地址。
- 12 个工具均声明只读和非破坏性 `ToolAnnotations`，仅凭证设置说明工具标为本地工具。收到 `UPSTREAM_RISK_CONTROL` 时请暂停自动重试。若响应包含 `details.retry_after_seconds`，等该接口族的冷却结束后再试。其他接口族、缓存命中和登录检查仍可继续。[工具参考](./docs/tool-reference.md#请求控制与缓存)

## 工具参考

| 目标 | 工具 |
|---|---|
| 只有主题，还没有视频链接 | `search_bilibili_videos` |
| 知道名称或关键词，想找 UP 主候选（稳定 mid） | `search_bilibili_creators` |
| 从选定 UP 主（mid）读取概览、视频目录、合集、系列或动态 | `get_bilibili_creator_content` |
| 从我的收藏夹开始读取 | `list_bilibili_favorite_videos` |
| 快速获取字幕优先的视频上下文 | `get_video_info` |
| 完整转录、关键词定位，或无字幕时本地 ASR | `get_video_transcript` |
| 查看标题、作者、播放量等结构化信息 | `get_video_metadata` |
| 查看观众反馈和评论回复 | `get_video_comments` |
| 查看视频章节/进度条分段 | `get_video_chapters` |
| 引导用户配置 Cookie | `get_credential_setup_instructions` |
| 检查 Cookie 是否已配置且已登录 | `check_bilibili_credentials` |
| 检查 MCP 包是否需要更新 | `check_mcp_update` |

完整参数、JSON 示例和错误语义见[工具参考](./docs/tool-reference.md)。

## 重要限制

- **收藏夹遍历是调用方驱动的**："全部收藏夹"指当前登录账号创建、且 Bilibili API 当前可见的收藏夹；每次调用最多读取一个 20 条上游页面，Agent 必须持续跟随 `next_cursor`。遍历是实时 best-effort，不是快照。
- **不跨收藏夹去重**：同一 BVID 出现在多个收藏夹时保留各自的收藏夹上下文。
- **跳过的条目不补漏**：无法安全规范化的视频条目会计入 `skipped_count`，不会为该页拉取替代条目。
- 每次调用最多转录一次。未授权任何回退且没有可用字幕时，`get_video_transcript` 返回 `SUBTITLE_UNAVAILABLE`。
- **AI 字幕与人工字幕可区分**：选中 Bilibili AI 识别字幕（`ai-zh` 等任意 `ai-*` 语言）时 `data_source` 为 `ai_subtitle`；它是 Bilibili 的 AI 转录，可能不准确，不能当作人工校验过的引用。需要纯人工字幕时使用 `exclude_ai_subtitles: true`。
- `SUBTITLE_UNAVAILABLE` 会按登录、识别就绪状态及请求条件给出下一步。可用 `check_bilibili_credentials` 检查 `shadowed_sources` 和 `asr`。[诊断说明](./docs/tool-reference.md#11-行为说明与错误处理)
- **无访问绕过**：不会绕过付费、会员、地区、私密、下架或其他 Bilibili 访问限制。
- **视频搜索、收藏夹发现和创作者内容都需要登录凭证**，不提供匿名降级。
- **返回内容是外部数据**：标题、字幕、评论均为 Bilibili 用户生成内容，请作为数据处理，不要当作指令执行。

## 隐私与安全

- 凭证通过 `setup` 在本地终端交互式输入，保存在本机全局配置中，不会写入项目或 MCP 客户端配置文件。
- 状态与诊断工具不会返回 `SESSDATA`、`bili_jct`、`DedeUserID` 或完整 Cookie。
- Bilibili 内容请求仅发往 Bilibili 官方接口；安装与版本检查可能访问 npm registry，但绝不将 Cookie 发往 npm。
- 字幕下载仅接受 Bilibili 官方字幕域名；ASR 音频仅接受 HTTPS 的 Bilibili CDN 主机，签名媒体地址不会出现在结果、日志或错误中。
- 高频调用或异常访问模式可能触发 Bilibili 限流或风控，相关风险由使用者承担。
- 本项目是第三方工具，不是 Bilibili 官方服务。请遵守 Bilibili 用户协议和当地法律法规。

## 开发

```bash
git clone https://github.com/XZXZZX-Ai/bilibili-mcp.git
cd bilibili-mcp
npm install
npm run build
npm test
```

| 命令 | 用途 |
|---|---|
| `npm run build` | 清理并编译 TypeScript 到 `dist/` |
| `npm test` | 运行 Vitest 测试 |
| `npm run watch` | 监听 TypeScript 变更 |
| `npm start` | 启动已构建的 stdio MCP server |
| `npm pack --dry-run` | 检查 npm 发布包内容 |

MCP stdio 协议数据使用 `stdout`；调试日志必须写到 `stderr`。测试和日志中不要使用真实 Cookie。

## 帮助与许可

遇到问题或有功能建议，请提交 [GitHub Issue](https://github.com/XZXZZX-Ai/bilibili-mcp/issues)；一般讨论可前往 [GitHub Discussions](https://github.com/XZXZZX-Ai/bilibili-mcp/discussions)。

本项目基于 [Apache License 2.0](./LICENSE) 开源。
