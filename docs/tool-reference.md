# Bilibili MCP 工具参考

[返回中文 README](../README.md) · [English](./tool-reference.en.md) · [客户端接入](./client-setup.md)

本页保存 12 个 MCP 工具的详细行为、参数、示例、错误结构和运行时请求控制。安装与首次调用请先看项目 README。

接受 `bvid_or_url` 的五个视频工具均支持 BV 号、完整视频链接和 HTTPS `b23.tv` 视频分享短链。短链解析最多请求三次，总时限五秒，且不携带登录凭证。分集仍由显式 `page` 参数指定。

## 快速选择

| 目标 | 推荐工具 | 返回重点 |
|---|---|---|
| 只有主题，还没有视频链接 | `search_bilibili_videos` | 最多 10 个普通视频候选及可继续调用的 BVID；不自动抓取字幕或评论 |
| 只有主题，想找 UP 主候选 | `search_bilibili_creators` | 最多 10 个 Creator 候选及其稳定数字 `mid`；显示名称模糊且不唯一，不做自动选择 |
| 从选定 UP 主（mid）读取概览、视频目录、合集、系列或动态 | `get_bilibili_creator_content` | 一个实时概览或有界内容页（最多 20 条），按 `next_cursor` 翻页；不下载图片或自动抓取视频证据 |
| 从我的 Bilibili 收藏夹开始读取 | `list_bilibili_favorite_videos` | 当前账号所有创建的收藏夹的一页视频（最多 20 条），按 `next_cursor` 翻页直到结束；不读取字幕、评论或下载 |
| 想让 AI 总结一个视频 | `get_video_info` | 字幕优先；无字幕时返回标题、简介、标签 |
| 只想拿完整转录文本或关键词定位 | `get_video_transcript` | 按授权读取字幕或本机转录，语音段支持时间区间、关键词和证据链接 |
| 想查看标题、作者、播放量等结构化信息 | `get_video_metadata` | 标题、作者、时长、发布时间、标签、统计数据、多P分集列表（`pages`） |
| 想看观众反馈和热门评论 | `get_video_comments` | 热门评论、时间戳评论、可选回复 |
| 想看视频章节/进度条分段 | `get_video_chapters` | 章节标题、起止时间；无章节时返回空列表 |
| 让 agent 引导用户配置 Cookie | `get_credential_setup_instructions` | 安全配置步骤、推荐命令、注意事项 |
| 检查凭据、登录及本地 ASR 状态 | `check_bilibili_credentials` | `configured`、`source`、`logged_in`、`shadowed_sources`、`asr`、`next_steps`、`next_steps_zh` |
| 检查 MCP 包是否需要更新 | `check_mcp_update` | current_version、latest_version、update_available、notes_zh、更新命令 |

## 工具能力与行为边界

全部 12 个 MCP 工具都声明 `readOnlyHint: true` 和 `destructiveHint: false`。`get_credential_setup_instructions` 声明 `openWorldHint: false`，其余 11 个可能访问网络的工具声明 `openWorldHint: true`。

### 1. 视频总结 (`get_video_info`)
- 优先获取视频的 CC 或 AI 字幕
- 无字幕时自动降级为视频标题、简介和标签
- 支持多语言字幕选择（默认优先简体中文）
- 可手动指定偏好字幕语言：`zh-Hans`、`zh-CN`、`zh-Hant`、`en`、`ja`、`ko`、`ai-zh`；`ai-zh` 会原样传入选择逻辑，未知值返回 `VALIDATION_ERROR`
- 选中任意 Bilibili AI 识别字幕（`ai-zh`、`ai-en` 等 `ai-*` 语言）时结果 `data_source` 为 `ai_subtitle`（不是 `subtitle`）；`ai_subtitle` 是 Bilibili 的 AI 转录，可能不准确，不能当作人工校验过的引用
- 跳过已知不可用的轨道，找到可用候选后返回正文与 `verification`。没有可用字幕时返回简介且不缓存，始终不运行 ASR。
- 可选参数 `exclude_ai_subtitles`：排除全部 AI 字幕（`ai-zh`、`ai-en` 等 `ai-*` 语言），只保留人工字幕；仅剩 AI 字幕时视为无字幕并返回简介降级（默认 `false`）

### 2. 评论总结 (`get_video_comments`)
- 获取视频热门评论，辅助判断视频真实口碑
- 自动过滤表情占位符（如 `[doge]`）以保持文本整洁
- 热门模式优先保留包含视频时间点的评论（如 `05:20`）；时间模式保留主评论的上游时间顺序
- 支持两种详细程度：
  - `brief`: 10 条热门评论速览
  - `detailed`: 20 条热门评论 + 高赞连带回复
- 可选参数：
  - `limit`: 主评论数量，整数 `1-50`，覆盖 `detail_level` 的默认主评论数量；若包含子回复，扁平的 `comments[]` 总条数可超过 `limit`
  - `sort`: 排序方式 `"hot"`（按热度，默认）或 `"time"`（按时间）
  - `include_replies`: 是否包含高赞回复（默认 `true`）

### 3. 视频转录 (`get_video_transcript`)

传入 `bvid_or_url`。`page` 从 1 开始。成功返回格式化 JSON 文本和内容相同的 MCP `structuredContent`，包括 `bvid`、`title`、`page`、`transcript`、`data_source` 和指向当前分 P 的 `source_url`。知道语言时另有 `language`。本节说明 Wave 3 分支的行为，需使用匹配的服务端。

#### 选轨与证据

- `preferred_lang` 可选 `zh-Hans`（默认）、`zh-CN`、`zh-Hant`、`en`、`ja`、`ko`、`ai-zh`，其他值报 `VALIDATION_ERROR`。`exclude_ai_subtitles: true` 先排除全部 `ai-*`，默认关闭。优先精确匹配语言代码，再找同语种、中文、英文和其他语言。组内优先人工字幕。显式 `ai-zh` 可优先选择中文自动字幕。
- 每次最多检查 3 个不同地址，找到可用轨就停止。人工字幕单读，Bilibili AI 字幕双读。空轨、结尾超出可信时长 5 秒以上、双读不一致的轨道会被跳过。只对 `ai-zh` 做额外检查，正文至少 80 个 Unicode 字母且汉字少于 10% 时跳过。还有未检查的候选时，超限会报错，请指定语言。
- `verification` 可出现在字幕、简介或 `SUBTITLE_UNAVAILABLE` 中。`tracks_checked` 是检查的候选数，`rejected` 是已跳过的原因，`checks` 是已做的检查，`limitations` 记录限制。`status` 为 `usable`、`uncertain`、`missing` 或 `unusable`。内容稀疏、样本字数少或时长未知等情况会保留可疑正文并标明限制。`audio_not_checked` 表示未听音核验。稳定也可能离题。`get_video_info` 共用这些规则，始终不调用 ASR。

#### 授权与来源

按表中顺序应用第一个符合的条件。`setup --asr` → `p` 中保存的本机模式只影响这个工具，切换模型后仍生效。

| 请求 | 行为 |
|---|---|
| `force_asr: true` | 跳过选轨，即使 `fallback_to_asr: false` 也直接请求本地识别，可复用匹配的缓存 |
| `fallback_to_asr: false` | 禁止本次自动转录 |
| `fallback_to_asr: true` | 字幕优先，缺可用字幕时明确允许本机转录。即使模式为 `local-first` 也先看字幕 |
| 仅指定 `force_asr: false` | `local-first` 本次按 `smart` 处理，其他模式不变 |
| 省略两项 | `on-demand`（默认）不自动识别。`smart` 只在确认无可用字幕时自动识别。`local-first` 直接尝试本机识别 |

仅剩被排除的 AI 字幕视为无候选。空列表需要验证登录。`uncertain`、关键词未命中、凭证失效、网络、解析和风控错误都不会触发智能回退。`COOKIE_EXPIRED` 等错误直接返回。`fallback_to_description` 默认关闭，显式开启也只对纯文本有效。没有可用字幕且未获准识别，或获准后播放接口明确返回空音轨时，才可返回 `description`。不能用简介掩盖识别失败。

#### 定位与开销

- `include_timestamps: true` 在每行前添加 `[HH:MM:SS --> HH:MM:SS]`。`start_seconds` 和 `end_seconds` 为非负秒数，可单独使用，结束不得早于开始。保留接触任一边界或在区间内的完整语音段。
- `query` 做不区分大小写的字面搜索，最长 100 字符。`max_matches` 为 1–20，默认 10。`context_segments` 为每侧 0–5 段，默认 1。先按区间筛选，再查关键词及上下文。每个 `matches[]` 提供指向原始分 P 秒数的 `timestamp_url`。零命中也可成功返回。
- `data_source` 分别为 `subtitle`、`ai_subtitle`、`description` 或 `asr`。本机结果有 `asr.provider`、`model`、`timing`，按来源另有 `device`、`profile` 或 `ownership`。`speech_segment` 表示语音段，不能推断逐字对齐。

| `asr.provider` | 时间能力和边界 |
|---|---|
| `faster-whisper` | 托管或 `ownership: "imported"`，支持语音段和区间识别。中文分段另标 `profile: "mandarin"`。`coverage` 表示已有局部结果覆盖的原始秒数区间。`processed_seconds` 是实际输入的音频秒数，包含前后各最多 5 秒的上下文。仅在上下文中的段不会出现在结果中 |
| `funasr` | `ownership: "user"`，实验性 Nano，`fixed_window` 和 `window_seconds: 30`，只提供文本 |
| `local_service` | `ownership: "user"`，可信回环服务，按实际返回标记 `speech_segment` 或 `untimed`。不支持局部识别，完整的语音段缓存可回答其覆盖范围内的查询 |

区间识别仍整条下载，缺少可靠时间线或所需音频时失败，不能自动重试全量。固定窗口和无时间结果不支持时间戳、区间或关键词定位。服务须由用户在本机配置，工具不接受路径、地址、密钥或安装指令。

自动识别单独限时 120 秒，不含下载。测速不足时最多接受 120 秒音频，含区间前后文。同一配置至少有 3 次有效记录后，按最近最多 5 次中最慢的耗时比估算，仅计处理至少 10 秒音频的非空成功任务。Python 还检查解码样本数，回环服务按元数据估算并限制请求时长。显式授权可跳过自动预算，仍受下列硬限制。

每次只处理一个分 P，同一进程最多一个识别任务，不排队。单 P 最长 7,200 秒，音频 128 MiB，最多 3 个地址，每个最多 3 次重定向，下载限 120 秒，显式识别限 30 分钟。Python 子进程内存上限 4 GiB，识别输出上限 2 MiB、10,000 段、500,000 字符。取消、失败或超时都会清理临时文件。

### 4. 视频元数据 (`get_video_metadata`)
- 返回视频标题、作者、时长、发布时间、描述、标签、播放/点赞/投币等统计信息
- 返回多P分集列表（`pages`），含分集编号、CID、标题和时长
- 不获取字幕或评论

### 5. 视频章节 (`get_video_chapters`)
- 返回 Bilibili 创作者/平台定义的视频章节（进度条分段），含章节标题和起止时间
- 无章节时返回空列表（`chapters: []`），不推断章节
- 可选参数 `page`：多P视频分集编号

### 6. 视频发现 (`search_bilibili_videos`)

- 按关键词返回 Bilibili 综合排序的普通视频候选；默认 5 条，最多 10 条。
- 候选只包含可选择和传给现有工具的元数据，不自动获取字幕、评论，也不进行 AI 重排。
- 必须先配置且登录 Bilibili Cookie；成功结果同时提供格式化 JSON 文本和内容相同的 MCP `structuredContent`。

### 7. 创作者搜索 (`search_bilibili_creators`)

- 按关键词返回 Bilibili 平台排序的 Creator 候选；默认 5 条，最多 10 条。
- 每个候选携带稳定数字 `mid`（唯一身份）、显示名称、简介、头像 URL、粉丝数、视频数、等级和本地推导的 `source_url`；`mid` 是正安全整数且名称非空时才接受该候选，畸形字段规范化为空字符串或 0。
- 显示名称模糊且不唯一：重名/近似名保持为独立候选，按 Bilibili 原始顺序返回；本工具不自动选择某个 Creator，也不抓取候选内容。
- 必须先配置且登录 Bilibili Cookie；成功结果同时提供格式化 JSON 文本和内容相同的 MCP `structuredContent`。

### 8. 收藏夹发现 (`list_bilibili_favorite_videos`)

- 从当前已登录账号自动发现所有创建的收藏夹，逐 Folder 逐页返回其中的视频成员。
- 每次调用最多返回上游一页（固定 20 条）；`next_cursor` 是不透明、无状态、版本化的 base64url 令牌，记录下一个 Folder 与页码，并带有检测损坏的校验和。
- 游标在所有网络请求前严格校验：类型、长度（1-256）、字符集（仅 base64url）、校验和（旧版游标仍可用）、字段结构、版本、正整数 Folder ID 与页码。
- 续读规则：当前 Folder 的 `has_more=true` 时游标指向同 Folder 下一页；上游返回空 `medias`（即使 `has_more=true`）或 `has_more=false` 时，游标指向下一个 Folder 的第 1 页；最后一个 Folder 的最后页省略 `next_cursor`。
- 同一 BVID 出现在多个 Folder 中时，会在各自 Folder 上下文中各返回一次（“收藏成员关系”语义）；本 MCP 不做跨 Folder 去重。
- `skipped_count` 报告上游返回但无法安全规范化的行数（如无效 BVID、空标题）；不会触发额外的替换请求。
- 上游的 `media_count` 只是 Bilibili 报告的计数，可能高于当前可见或可调用的行数，结果只保证返回上游当前页面内容。
- 遍历是对 Bilibili 当前实时状态的 best-effort 读取，不提供快照隔离；续读期间新增、删除或移动收藏成员可能导致顺序或可见结果变化。
- 不持久化、不缓存、不下载、不抓取字幕/评论/章节/搜索结果；不会发起匿名降级请求。
- 必须先配置且登录 Bilibili Cookie；成功结果同时提供格式化 JSON 文本和内容相同的 MCP `structuredContent`。
- 可选参数：
  - `cursor`: 上一次成功调用返回的不透明续读令牌。首次调用请省略。

### 9. 创作者内容发现 (`get_bilibili_creator_content`)

- 从调用方选定且已验证的一个 Creator `mid` 出发，读取 Bilibili 空间页面当前可见的实时内容，`section` 五选一：
  - `overview`：返回一个受字节限制的实时主页概览（名称、简介、头像、等级、`video_count` 和 `live_state`；`follower_count` 仅在上游提供有效 `fans` 事实时出现，绝不编造为 0）。`video_count` 优先取 `acc/info` 上游值；上游不提供时才允许一次有界的 `arc/search` 计数探测（`pn=1, ps=1, order=pubdate`），绝不自行编造计数。
  - `videos`：返回当前可列出的视频目录的一页（最多 20 条 BVID 元数据行）；`next_cursor` 是不透明、无状态、版本化的 base64url 令牌，绑定 mid、内容段和下一页号。
  - `collections` / `series`：不传 `container_id` 时分别列出 Collection 或 Series 容器；传入该段返回的容器 ID 时，只遍历所选容器的一页 `members`。两类容器保持独立，不与多 Part Video 或 Favorite Folder 混用。
  - `dynamics`：返回一页 Creator Dynamic（最多 20 条），包括有界文字、图片 URL 与可用尺寸、关联 BVID、发布时间和转发时的原动态关系。普通动态即使浏览器 URL 使用 `/opus/` 仍是 Dynamic；不提取专门的长文/Opus 正文。
- 游标在任何网络请求前严格校验，并绑定请求 mid、section，以及正安全整数页码与可选容器 ID，或 `dynamics` 的不透明上游 offset；不匹配或越界时返回 `VALIDATION_ERROR`，不会发出任何请求。
- `continuationProven` 决定 `next_cursor`：有 `videos_total` 且 `page * 20 < videos_total` 时返回下一页；无总数但当前页的原始上游行数恰好 20 行时也返回下一页，避免单条畸形行截断遍历；发出 `page + 1` 前会证明其 `page * 20` 算术仍为安全整数。
- `skipped_count` 报告上游返回但无法安全规范化的行数（如无效 BVID、空标题），不会触发额外的替换请求；联合投稿行的行内 mid 可能与所选创作者不同，保留该行并使用行内作者。
- 每行只含可继续传给现有证据工具的元数据：`bvid`、标题、简介、封面、分类、时长、发布时间、作者、播放/弹幕/评论计数和 `source_url`；时长解析上游 `length`（分钟可大于 59）并兼容数值 `duration`，发布时间以 `created` 为准；`arc/search` 语义下 `comment` 是评论数、`video_review` 是弹幕数；`is_charge_video` 仅在上游显式真值证据（`is_pay`/`is_charging_arc`/`elec_arc_type` 或兼容字段 `is_charge_video`）存在时为 `true`；`access` 恒为 `"unknown"`（本工具不做访问探测）。
- Collection/Series 列表和成员页保留 Bilibili 顺序、最多 20 条，并用 `skipped_count` 报告无法安全规范化的目标类型行；同一 BVID 在不同容器中保留不同 Membership，不做全局去重。结果都是实时非快照状态。
- Dynamic 保留上游顺序，并把原发、转发、纯文字、图片、视频分享或未知类型明确标为 `text`、`image`、`video`、`repost` 或 `unknown`；每行含 `dynamic_id`、`upstream_type`、`published_at`、有界 `text`、最多 9 个 `images[]`、最多 20 个 `referenced_bvids[]`、`source_url`，转发另含有界 `original`。关联 BVID 只表示动态中的关系，不证明该视频归动态作者所有。
- 不持久化、不缓存、不下载/代理图片、不做 OCR、图片描述或视觉模型推理；不自动抓取字幕/评论/章节/搜索结果、关联视频详情，也不自动读取其他容器成员或爬取完整目录。
- 必须先配置且登录 Bilibili Cookie；成功结果同时提供格式化 JSON 文本和内容相同的 MCP `structuredContent`。
- 参数：
  - `mid`（必填）：要读取的 Creator 数字 `mid`（正安全整数）。
  - `section`（必填）：`"overview"`、`"videos"`、`"collections"`、`"series"` 或 `"dynamics"`。
  - `container_id`（可选）：仅用于 `collections` 或 `series`；省略时列容器，提供时读取所选容器成员。
  - `cursor`（可选）：上一次同 mid、同 section、同容器模式成功调用返回的不透明令牌。`overview` 不接受游标。

### 10. 凭证助手工具

- `get_credential_setup_instructions` 首选 `npx -y @xzxzzx/bilibili-mcp@latest setup`，引导用户在本机用手机 B站 App 扫码，也提供手动 Cookie 入口。详见[扫码预览和手动粘贴指引](./client-setup.md#凭证配置与验证)。
- `check_bilibili_credentials` 检查凭据、真实登录状态、凭据遮蔽及当前本地识别配置。见[返回字段](#check_bilibili_credentials)。
- `check_mcp_update` 检查本地包版本与 npm latest 是否一致，并返回更新指引。用 `update_commands.npx_setup` 登录，`update_commands.npx_config` 保留给兼容旧流程。

### 11. 行为说明与错误处理

- **Cookie 过期智能检测**：当字幕获取为空时自动验证登录状态，区分“无字幕视频”与“凭证失效”，并抛出明确的 `COOKIE_EXPIRED` 错误，避免静默降级。

#### 无 Cookie 行为

- 部分公开视频元数据（`get_video_metadata`）可能在未登录状态下工作。
- 字幕（`get_video_info`、`get_video_transcript`）在未登录时可能无法获取、不完整或返回空结果。
- 评论（`get_video_comments`）在未登录时可能不完整、被限流或返回空列表。
- 视频发现（`search_bilibili_videos`）强制检查已配置且有效的登录凭证；不提供匿名降级。
- 创作者搜索（`search_bilibili_creators`）同样强制检查已配置且有效的登录凭证；不提供匿名降级。
- 收藏夹发现（`list_bilibili_favorite_videos`）必须从已登录的当前账号身份开始；不提供匿名降级，也不读取其他账号的公开收藏。
- 创作者内容发现（`get_bilibili_creator_content`）需要已配置且有效的登录凭证；不提供匿名降级，`access` 恒为 `"unknown"`，不探测资源是否可访问。
- 不建议依赖无 Cookie 模式获取字幕或评论。

#### Cookie 凭据来源

- `setup` 将登录保存到 `~/.bilibili-mcp/config.json`（`global_config`）。未被 `env` 遮蔽时，运行中的 MCP server 会在下一次读取凭据时自动加载更新，无需重启客户端。
- MCP 进程加载的 `env` 凭据优先，包括通过源码入口或显式加载的项目 `.env`。若 `shadowed_sources` 含 `global_config`，更新或移除覆盖它的凭据，再重连并检查。
- 支持的环境变量：`BILIBILI_SESSDATA`、`BILIBILI_BILI_JCT`、`BILIBILI_DEDEUSERID`。
- **切勿**在源码、脚本、文档、测试、日志或示例中硬编码 Cookie 值。
- 如果 Cookie 值曾出现在仓库历史中，应尽快到 Bilibili 账号设置中轮换/失效旧 Cookie。

对 `get_video_transcript`，`SUBTITLE_UNAVAILABLE` 的双语 `next_steps` 随本地状态变化。

- 凭据未配置时先在本机 `setup` 扫码。识别已就绪或旧安装可迁移时可明确选择 `fallback_to_asr: true`，否则用 `setup --asr` 配置、验证或修复。见[安装和复用](./client-setup.md#可选-asr-语音识别模型安装)。
- 设置了 `exclude_ai_subtitles: true` 时，错误会说明本次排除了 Bilibili AI 字幕，并提示可改为 `false` 后重试。
- 调用还未开启简介回退，且没有关键词搜索、时间戳输出或时段过滤时，可按提示设置 `fallback_to_description: true` 获取视频简介。

<details>
<summary><strong>查看结构化错误格式与错误码</strong></summary>

所有 MCP 工具的错误响应都使用统一的结构化 payload，同时保留向后兼容的 `error`、`message`、`code`、`next_steps` 字段，并新增中英双语与分类字段：

```json
{
  "error": true,
  "message": "Network request failed.",
  "message_en": "Network request failed.",
  "message_zh": "网络请求失败。",
  "code": "NETWORK_ERROR",
  "category": "network",
  "retryable": true,
  "user_action_required": false,
  "next_steps": ["Retry later.", "Check local network, proxy, firewall, or VPN settings if the problem repeats."],
  "next_steps_en": ["Retry later.", "Check local network, proxy, firewall, or VPN settings if the problem repeats."],
  "next_steps_zh": ["稍后重试。", "如果问题反复出现，请检查本机网络、代理、防火墙或 VPN 设置。"],
  "details": {
    "status_code": 503
  }
}
```

字段含义：

- `error` / `message` / `code` / `next_steps`：向后兼容字段；`next_steps` 与 `next_steps_en` 内容一致。
- `message_en` / `message_zh` / `next_steps_en` / `next_steps_zh`：显式中英文版本，便于客户端按语言渲染。
- `category`：错误分类（`validation` / `credentials` / `content` / `network` / `access` / `rate_limit` / `api` / `runtime` / `unknown`）。
- `retryable`：是否建议自动重试。
- `user_action_required`：是否需要用户介入才能解决。
- `details`：可选的附加信息（如 HTTP 状态码、超时毫秒数、Bilibili API 错误码），不包含 Cookie 或完整 URL。

支持的错误码：

| 错误码 | 含义 | 调用方建议 |
|--------|------|-----------|
| `VALIDATION_ERROR` | 输入参数不合法 | 检查并修正 `bvid_or_url` 或其他参数 |
| `COOKIE_EXPIRED` | Cookie 已失效或未登录 | 运行 `npx -y @xzxzzx/bilibili-mcp@latest setup` 扫码重登。若使用 `env`，更新它提供的凭据 |
| `SUBTITLE_UNAVAILABLE` | 视频无可用的字幕 | 按当前状态返回的 `next_steps` 操作 |
| `ASR_NOT_READY` | 本地方案不可用或已变化 | 运行 `setup --asr`，用 `m` → `test` 验证 |
| `ASR_AUDIO_UNAVAILABLE` | 无可靠时长、音频或连续时间线 | 检查分 P 和时间范围，避免无条件重试 |
| `ASR_BUDGET_EXCEEDED` | 自动识别超出预算 | 缩短区间、只读元数据，或获准后显式请求本机识别 |
| `ASR_TIMING_UNSUPPORTED` | 当前结果没有可靠的语音段 | 只读文本，或选择提供语音段的方案 |
| `ASR_RANGE_UNSUPPORTED` | 当前方案无法仅识别这段 | 换用 Whisper，或确认成本后单独请求整 P |
| `ASR_FAKE_IP_DNS` | 音频媒体通过标准 Fake-IP 的自动 HTTPS 连接失败 | 向用户解释三个安全方案，并等待用户明确选择；不要自动重试 |
| `SHORT_LINK_FAKE_IP_DNS` | `b23.tv` 通过标准 Fake-IP 的自动 HTTPS 连接失败 | 向用户说明 `+.b23.tv` 例外规则、使用 BV 号或完整视频链接的选项 |
| `ASR_LIMIT_EXCEEDED` | 分集、音频或输出超过安全限制 | 选择更短的 Part 或使用原生字幕 |
| `ASR_BUSY` | 已有一个本地 ASR 任务 | 当前任务完成后重试；不会排队 |
| `ASR_TRANSCRIPTION_TIMEOUT` | 本地转录超过 30 分钟 | 稍后重试或选择更短的 Part |
| `ASR_TRANSCRIPTION_FAILED` | 识别子进程或本机服务失败 | 复查本机设备和服务，运行 `m` → `test` |
| `ASR_OUTPUT_INVALID` | 识别结果无效或超限 | 检查输出格式、时间线和长度，勿转发原始响应 |
| `NETWORK_ERROR` | 网络请求失败（HTTP 5xx、连接错误等） | 稍后重试；如反复出现请检查网络/代理/防火墙 |
| `NETWORK_TIMEOUT` | 请求 Bilibili 超时 | 稍后重试；如反复出现请检查网络/代理/防火墙 |
| `API_RATE_LIMITED` | 触发 Bilibili API 频率限制（HTTP 429） | 等待一段时间后重试；降低调用频率或调大 `BILIBILI_RATE_LIMIT_MS` |
| `UPSTREAM_RISK_CONTROL` | Bilibili `-352`、HTTP `412` 或接口族冷却 | 暂停自动重试；若有 `details.retry_after_seconds`，请至少等待相应秒数 |
| `ACCESS_DENIED` | Bilibili 拒绝访问资源（权限不足、私密、地区或账号限制、已下架等） | 检查资源与账号访问权限，必要时运行凭据检查 |
| `PAID_VIDEO` | 视频可能需要付费、会员或额外权限 | 在 Bilibili 端确认；本 MCP 不会绕过付费或受限访问 |
| `COMMENTS_DISABLED` | 视频评论已关闭或访问受限 | 改用字幕或元数据工具；也可在 Bilibili 页面确认 |
| `BILIBILI_API_ERROR` | 其他 Bilibili API 错误 | 临时问题可稍后重试；持续出现请带错误码反馈 |
| `UNKNOWN_ERROR` | 未知错误 | 稍后重试；反馈时请勿包含 Cookie 或凭据 |

### ASR Fake-IP DNS 诊断

MCP 默认兼容 `198.18.0.0/15` 标准 IPv4 Fake-IP。仅当已校验的 `b23.tv` 短链或 Bilibili 音频 CDN 域名的全部 DNS 应答都是标准 Fake-IP 时，才使用本机代理映射，并强制校验证书和主机名。代理负责转发，MCP 无法独立确定最终的真实公网 IP。私有地址、混合应答及其他特殊用途地址仍被拒绝。

`ASR_FAKE_IP_DNS` 表示通过上述自动兼容方式建立 HTTPS 连接失败，导致所有尝试的音频路径均无法完成连接。这通常不是 Cookie、ASR 模型、BVID 或普通的临时播放故障。

AI Agent 应先解释原因，列出以下选择，然后等待用户明确选择：

1. **推荐：保留 TUN 和规则模式。** 编辑当前生效的代理配置，把精确规则 `+.bilivideo.com` 和 `+.bilivideo.cn` 加入 `fake-ip-filter`。保存并重新加载配置，或重启代理内核，然后重试 ASR。此方案仅让这些域名返回真实 IP，其他 TUN 行为和路由规则保持不变。
2. **改用真实公网 IP DNS 模式。** 切换到 `redir-host` 或等效模式。这会改变代理客户端的 DNS 行为；应用并重新加载设置后，再重试 ASR。
3. **不改变网络。** 改用 Human Subtitle（人工字幕）、Bilibili AI 字幕或视频简介。该次请求无法获得 ASR 转录（ASR Transcript）。

遇到 `SHORT_LINK_FAKE_IP_DNS` 时，将上述域名例外改为精确规则 `+.b23.tv`；也可以直接使用 BV 号或完整视频链接。

Agent 不得自动关闭 TUN、修改代理配置、使用公共 DoH 绕过用户的 DNS 策略、关闭 TLS 证书校验，或在设置未改变时盲目重试。不要对任意目标放行 `198.18.0.0/15`。

</details>

## 调用示例

> AI 客户端会自动将你的自然语言意图转换为对应的 JSON 调用。

### `get_credential_setup_instructions`

**适合**：agent 安装 MCP server 后，引导用户完成 Cookie 配置。

请求示例：

```json
{
  "name": "get_credential_setup_instructions",
  "arguments": {}
}
```

返回内容：推荐配置命令、全局安装命令、所需 Cookie 字段，以及 `security_notes_en` / `security_notes_zh` 双语安全提醒；不会返回任何 Cookie 值。

### `check_bilibili_credentials`

**适合**：检查当前环境是否已配置 Cookie，以及是否处于登录状态。

请求示例：

```json
{
  "name": "check_bilibili_credentials",
  "arguments": {}
}
```

返回字段如下，响应不会包含 Cookie 值。

| 字段 | 含义 |
|---|---|
| `configured`、`source` | 本机就绪检查（Local Readiness Check）报告检测到的凭据来源（`env` / `global_config` / `none`）。只要来源不是 `none`，`configured` 就为 `true`，凭据仍可能已过期。 |
| `shadowed_sources` | 被遮蔽的来源列表。可加载的 `global_config` 被 `env` 覆盖时为 `["global_config"]`，其余情况为空。 |
| `asr` | 只读本地摘要。`doctor --json` 在自动模式下另含 `preset`。含 `status`（`not_installed` / `incomplete` / `ready`）、`model`、`device`、`compute_type`、`device_readiness`、`migration_status`、`failure_category`，视配置附加 `provider`、`ownership`、`timing` 或 `profile`。不试跑，不代表服务在线。 |
| `logged_in` | 检测到来源时，向 Bilibili 发起实时会话验证（Live Session Verification）。有可用凭据时随请求发送。无来源时为 `false`，跳过网络验证。 |
| `next_steps`、`next_steps_en`、`next_steps_zh` | 兼容原有 `next_steps` 和双语指引字段。即使 `logged_in: true`，若检测到遮蔽也会给出处理指引。 |
| `security_notes`、`security_notes_en`、`security_notes_zh` | 凭据安全提醒。 |

### `check_mcp_update`

**适合**：检查当前安装的 MCP 包是否落后于 npm latest，并给出安全更新命令。

请求示例：

```json
{
  "name": "check_mcp_update",
  "arguments": {}
}
```

返回内容：`current_version`、`latest_version`、`update_available`、`recommended_mcp_config`、`update_commands`，以及双语 `notes_en` / `notes_zh`；不会自动更新包。

### `search_bilibili_videos`

**适合**：只有一个主题，需要先在 Bilibili 内找到少量候选视频。

请求示例：

```json
{
  "name": "search_bilibili_videos",
  "arguments": {
    "query": "MCP 入门",
    "limit": 5
  }
}
```

返回内容：综合排序的普通视频候选及其 `bvid`、标题、作者、时长、发布时间、播放量、简介片段和源链接。搜索需要有效登录凭证，且不会自动读取候选视频的字幕或评论。

### `search_bilibili_creators`

**适合**：让 Agent 从主题/关键词出发，获得 Bilibili UP 主候选及其稳定数字 `mid`，用于需要"按创作者身份继续"的场景。显示名称模糊且不唯一，每个候选都只是候选而非已解析身份；本工具不自动选择某个 Creator，也不抓取候选内容。

请求示例：

```json
{
  "name": "search_bilibili_creators",
  "arguments": {
    "query": "UP主",
    "limit": 5
  }
}
```

参数：

- `query`（必填）：搜索关键词。trim 后必须非空，最多 100 字符。
- `limit`（可选）：候选 Creator 数量，整数 1-10，默认 5。

返回内容：`query` 和按 Bilibili 原始顺序排列的 `results[]`。每项含稳定数字 `mid`（正安全整数，唯一身份）、`name`、`bio`、`avatar_url`、`follower_count`、`video_count`、`level` 和本地推导的 `source_url`。只有 `mid` 为正安全整数且名称非空时才接受该候选；畸形字段规范化为空字符串或 0。重名/近似名保持为独立候选。搜索需要有效登录凭证，不会自动读取候选的视频、动态、字幕、评论或其他详情。

### `list_bilibili_favorite_videos`

**适合**：让 Agent 从你已登录的 Bilibili 账号开始读取全部创建的收藏夹中的视频。MCP 协议始终分页：每次调用返回上游一页（最多 20 条），Agent 按返回的 `next_cursor` 继续调用直到没有该字段为止。**不要假设一次响应包含整个账号的收藏。**

请求示例（首次调用，不传 `cursor`）：

```json
{
  "name": "list_bilibili_favorite_videos",
  "arguments": {}
}
```

返回内容：`folders_total`、`folder`（当前 Folder 的 `id`、`title`、`media_count`）、`page`、`videos[]`（每项含 `bvid`、`title`、`author`、`duration_seconds`、`published_at`、`favorited_at`、`source_url`）、`skipped_count`，以及可选的 `next_cursor`。账号无任何有效收藏夹时只返回 `folders_total: 0`、`videos: []`、`skipped_count: 0`。

续读示例：

```json
{
  "name": "list_bilibili_favorite_videos",
  "arguments": {
    "cursor": "<上一次响应中的 next_cursor>"
  }
}
```

> 上游返回空 `medias` 时，即使 `has_more=true`，本工具仍会把当前 Folder 视为已结束并跳到下一个 Folder 的第 1 页，避免游标循环。若游标对应的 Folder 已不再属于当前账号（例如被删除或转移），返回 `VALIDATION_ERROR` 并提示“restart without a cursor”。

### `get_bilibili_creator_content`

**适合**：从 `search_bilibili_creators`（或任何来源）得到一个选定 Creator 的稳定数字 `mid` 后，读取主页概览、视频目录、Collection、Series 或动态。每次调用最多返回上游一页（最多 20 条），Agent 按返回的 `next_cursor` 继续调用直到没有该字段为止。**不要假设一次响应包含完整目录，也不要自动爬取全部页。**

概览请求示例：

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "overview"
  }
}
```

返回内容：`mid`、`section: "overview"`、`name`、`bio`、`avatar_url`、`level`、`video_count` 和 `live_state`；`follower_count` 为可选字段，仅在上游提供有效 `fans` 事实时出现，绝不编造为 0。`video_count` 优先取上游 `acc/info` 提供的值；上游不提供时才允许一次有界的计数探测，绝不编造计数。

视频目录请求示例（首次调用，不传 `cursor`）：

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "videos"
  }
}
```

返回内容：`mid`、`section: "videos"`、`page`、`videos_total`（有界时提供）、`videos[]`（每项含 `bvid`、`title`、`description`、`cover_url`、分类、`duration_seconds`、`published_at`、`author`、播放/弹幕/评论计数、`access: "unknown"`、`source_url`）、`skipped_count`、`live_state`，以及可选的 `next_cursor`。

续读示例：

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "videos",
    "cursor": "<上一次响应中的 next_cursor>"
  }
}
```

> 游标只接受上一次同 mid、同 `videos` section 返回的令牌；跨 mid、跨 section、`overview` 携带游标、页码越界或格式非法的游标都会在发出任何网络请求前返回 `VALIDATION_ERROR`。

合集列表与成员请求示例：

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"collections"}}
```

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"collections","container_id":1903592}}
```

Series 使用相同模式但 `section` 为 `"series"`，且必须使用 Series 列表返回的 `series_id`。容器列表返回 `collections[]` 或 `series[]`；成员页返回 `selected_collection` 或 `selected_series` 以及 `members[]`。成员游标绑定 mid、section 和 `container_id`，不得跨容器复用。

动态请求示例：

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"dynamics"}}
```

返回 `dynamics[]`、`skipped_count`、`live_state: "live"` 和可选 `next_cursor`。每项只提供有界文字、图片 URL/尺寸、关联 BVID 与转发关系；MCP 不下载或识别图片，也不自动读取关联视频。续读时把上次的 `next_cursor` 原样传回同一 mid 的 `dynamics` 请求；游标绑定 Creator 与 section，遍历期间上游内容变化可能影响顺序或可见结果。

### `get_video_transcript`

**适合**：需要把视频内容交给 AI 做摘要、笔记、问答或知识整理。

请求示例：

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "preferred_lang": "zh-Hans",
    "fallback_to_description": false,
    "fallback_to_asr": false
  }
}
```

返回内容：`bvid`、`title`、可选的 `language`、`transcript`（按行合并）、`data_source`（`subtitle`、`ai_subtitle`、`asr` 或 `description`）、`page`（分集编号）。

> 示例以 `fallback_to_asr: false` 禁用自动识别。省略该参数可遵循本机模式。没有可用字幕且未启用回退时返回 `SUBTITLE_UNAVAILABLE`，请按 `next_steps` 操作。

**显式 ASR 回退示例**：

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "page": 1,
    "fallback_to_asr": true,
    "include_timestamps": true
  }
}
```

示例在无可用字幕时允许本机识别。时间戳需要语音段。只关心第 60 到 90 秒时可加 `"start_seconds": 60, "end_seconds": 90`。若无论有无字幕都要以音频为准，改用 `force_asr: true`。

**排除 AI 字幕示例**：

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "exclude_ai_subtitles": true
  }
}
```

`exclude_ai_subtitles: true` 时只从人工字幕中选择；仅剩 AI 字幕（`ai-zh`、`ai-en` 等 `ai-*` 语言）时视为无字幕，可配合 `fallback_to_asr` 或 `fallback_to_description`。

**关键词搜索示例**：

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "query": "深度学习",
    "max_matches": 5,
    "context_segments": 1
  }
}
```

搜索模式返回：`query`、`total_matches`、`returned_matches`、`truncated`、`matches`（含 `start_seconds`、`end_seconds`、`content`、`context`）和紧凑 `transcript`。

**定时区间转录示例**：

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "page": 1,
    "include_timestamps": true,
    "start_seconds": 120,
    "end_seconds": 300
  }
}
```

### `get_video_metadata`

**适合**：想快速了解视频基本信息，不需要字幕或评论内容。

请求示例：

```json
{
  "name": "get_video_metadata",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD"
  }
}
```

返回内容：`bvid`、`title`、`author`、`duration`、`pubdate` / `pubdate_timestamp`、`description`、`tags`、`pages`（多P分集列表）和 `stats`（播放、点赞、投币、收藏、分享、评论、弹幕）。

### `get_video_chapters`

**适合**：获取 Bilibili 创作者定义的视频章节，用于导航或定位。

请求示例：

```json
{
  "name": "get_video_chapters",
  "arguments": {
    "bvid_or_url": "BV1vL411G7N7"
  }
}
```

返回内容：`bvid`、`page`、`cid`、`title`、`chapters`（数组，每项含 `title`、`start_seconds`、`end_seconds`）。无章节时 `chapters` 为空数组。

### `get_video_info`

**适合**：让 AI 总结视频核心内容——会优先尝试字幕，无字幕时回退到简介和标签。

请求示例：

```json
{
  "name": "get_video_info",
  "arguments": {
    "bvid_or_url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "preferred_lang": "zh-Hans"
  }
}
```

返回内容：`data_source`（`subtitle`、`ai_subtitle` 或 `description`）、`video_info`（标题、描述、标签、字幕文本、发布时间）。

> `preferred_lang` 仅接受 `zh-Hans`、`zh-CN`、`zh-Hant`、`en`、`ja`、`ko`、`ai-zh`；显式传入 `ai-zh` 不会被改写为其他语言，未知值返回 `VALIDATION_ERROR`。无字幕视频会自动降级返回描述和标签（即 `data_source: "description"`）。`data_source: "ai_subtitle"` 表示选中了 Bilibili AI 识别字幕——它是 AI 转录，可能不准确，不能当作人工校验过的引用。需要纯人工字幕时传 `exclude_ai_subtitles: true`。

### `get_video_comments`

**适合**：想了解观众对视频的真实评价、找精彩时间点。

请求示例：

```json
{
  "name": "get_video_comments",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "detail_level": "detailed",
    "limit": 10,
    "sort": "hot",
    "include_replies": true
  }
}
```

返回内容：`comments[]`（含 `author`、`content`、`likes`、`timestamp`、`has_timestamp`）、`summary`（总数和时间戳评论数）。

`sort: "time"` 保留主评论的上游最新顺序，不按点赞数或正文中的视频时间点重排。详细模式包含回复时，先返回主评论，再按主评论顺序追加每条最多 3 条子回复；不将主评论和子回复混排成一个全局时间序列。`sort: "hot"` 保留视频时间点优先、再按点赞数排序的行为。

> `limit` 只限制主评论数量；当 `include_replies: true` 且 `detail_level: "detailed"` 时，扁平的 `comments[]` 还包含子回复，因此总条数可超过 `limit`。Cookie 过期或未登录可能导致评论为空。`sort: "time"` 可获取最新评论，`include_replies: false` 不返回子回复。

---

## 请求控制与缓存

### 会话转录缓存与进度

会话转录缓存按凭证、分 P、语言偏好和 AI 排除设置隔离。仅保留在进程内存，最近最少使用的结果先淘汰，最多 32 条、8 MiB、30 分钟。模型、设备和本地来源也参与识别结果的区分。缺字幕、错误、简介不缓存。

两个工具可共享字幕。`force_asr` 和本机优先只查识别结果。按需模式显式允许回退时，可在没有字幕缓存时直接复用此前的识别结果。智能模式会先检查字幕是否恢复。局部缓存必须覆盖整个请求范围，不能拼接。相同授权和范围的并发请求可共享工作，最后一个等待者取消才中止底层操作。

在 MCP 请求的 `_meta` 提供字符串或数字 `progressToken` 可收到 `notifications/progress`。进度按实际执行阶段报告，可能包括下载、加载、识别、完成。命中缓存无需启动任务。消息不含转录内容、凭据或临时路径。

### 上游风控冷却

视频、字幕和评论保留各自的接口回退。受保护请求第一次收到 Bilibili `-352` 时，会刷新浏览器指纹和请求签名缓存，并在原请求时限内重试一次。最终遇到 `-352` 或 HTTP `412` 时返回双语 `UPSTREAM_RISK_CONTROL`，标记 `retryable: false` 和 `user_action_required: true`。详情包含 `endpoint_family`，以及 `api_code` 或 `status_code`。

同一接口族的请求连续两次出现未恢复的风控失败，且间隔不超过 60 秒时，冷却 15 秒。冷却后只放行一次恢复探测。探测再次遇到风控时冷却 30 秒，成功则清空计数。冷却期间响应附带 `details.retry_after_seconds`。搜索、评论、创作者内容、收藏、视频和短链各有自己的计数；短链遇到 HTTP `412` 时使用 `short_link` 接口族，直接 BV 号和完整视频链接仍可访问。缓存命中、本地凭证设置说明、登录检查以及其他接口族仍可访问。重新载入凭证后冷却清除。


为降低触发 Bilibili 风控和接口限流的概率，已内置以下请求控制策略：

- **请求启动间隔**：默认 500ms（0.5 秒），可通过 `BILIBILI_RATE_LIMIT_MS` 调整。
- **执行方式**：对 API 请求启动做节流，避免瞬时大并发；适合本地单用户 MCP 使用。
- **重试策略**：对 408、429、5xx、网络错误和超时进行最多 3 次指数退避重试。
- **超时控制**：默认 10 秒，可通过 `BILIBILI_REQUEST_TIMEOUT_MS` 调整。
- **缓存容量**：默认 100 条，可通过 `BILIBILI_CACHE_SIZE` 调整。
- **User-Agent**：可通过 `USER_AGENT` 覆盖默认请求头。

三个数值变量必须是完整的十进制正安全整数；空值、部分数字、`0`、负数及非安全整数会触发配置错误并阻止启动。两个毫秒变量还必须不超过 Node.js 计时器上限 `2147483647`；缓存容量没有额外的人为上限。

以上环境变量均在 MCP server 进程启动时读取，修改后需重启 MCP 客户端或重连 MCP server 才能生效。

---
