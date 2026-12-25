import {
  RETIRED_FUNASR_GUIDANCE_EN,
  RETIRED_FUNASR_GUIDANCE_ZH,
  type AsrDeviceReadiness,
  type AsrStateKind,
} from "../asr/state.js";
import {
  AsrError,
  BilibiliAPIError,
  CommentsDisabledError,
  NetworkError,
  NoSubtitleError,
  PaidVideoError,
  ResourceLimitError,
  ShortLinkFakeIpDnsError,
  TimeoutError,
  UpstreamResponseError,
  UpstreamRiskControlError,
  type AsrBudgetDetails,
  type UpstreamEndpointFamily,
  ValidationError,
} from "./errors.js";
import {
  buildCredentialNextStepsEn,
  buildCredentialNextStepsZh,
  CREDENTIAL_EXPIRED_EN,
  CREDENTIAL_SETUP_COMMAND,
} from "./credential-guidance.js";
import { boundedRemoteText } from "./bounded-text.js";
import { redactSecrets } from "./logger.js";

export type StructuredErrorCode =
  | "VALIDATION_ERROR"
  | "COOKIE_EXPIRED"
  | "SUBTITLE_UNAVAILABLE"
  | "NETWORK_ERROR"
  | "NETWORK_TIMEOUT"
  | "SHORT_LINK_FAKE_IP_DNS"
  | "API_RATE_LIMITED"
  | "UPSTREAM_RISK_CONTROL"
  | "ACCESS_DENIED"
  | "PAID_VIDEO"
  | "COMMENTS_DISABLED"
  | "BILIBILI_API_ERROR"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "UNKNOWN_ERROR";

export type StructuredErrorCategory =
  | "validation"
  | "credentials"
  | "content"
  | "network"
  | "access"
  | "rate_limit"
  | "api"
  | "resource"
  | "runtime"
  | "unknown";

export interface StructuredErrorPayload {
  error: true;
  verification?: NoSubtitleError["verification"];
  message: string;
  message_en: string;
  message_zh: string;
  code: StructuredErrorCode | string;
  category: StructuredErrorCategory;
  retryable: boolean;
  user_action_required: boolean;
  next_steps: string[];
  next_steps_en: string[];
  next_steps_zh: string[];
  details?: {
    status_code?: number;
    endpoint_family?: UpstreamEndpointFamily;
    retry_after_seconds?: number;
    timeout_ms?: number;
    api_code?: string | number;
    budget_seconds?: number;
    requested_seconds?: number;
    active_speech_seconds?: number;
    suggested_chapters?: AsrBudgetDetails["suggested_chapters"];
    suggested_ranges?: AsrBudgetDetails["suggested_ranges"];
  };
}

export interface StructuredErrorContext {
  credentialsConfigured: boolean;
  asrStatus: AsrStateKind;
  asrDeviceReadiness: AsrDeviceReadiness;
  asrRetiredProvider?: "funasr";
  excludeAiSubtitles: boolean;
  fallbackToDescriptionAvailable: boolean;
}

function withCompatibilityNextSteps(
  payload: Omit<StructuredErrorPayload, "next_steps">,
): StructuredErrorPayload {
  return {
    ...payload,
    next_steps: payload.next_steps_en,
  };
}

function safeValidationMessage(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return "Invalid input";
  const redacted = redactSecrets(error.message);
  return boundedRemoteText(redacted, 512) || "Invalid input";
}

export function buildStructuredErrorPayload(
  error: unknown,
  context?: StructuredErrorContext,
): StructuredErrorPayload {
  if (
    error instanceof ValidationError ||
    (error instanceof Error && error.name === "ValidationError")
  ) {
    return withCompatibilityNextSteps({
      error: true,
      message: safeValidationMessage(error),
      message_en: safeValidationMessage(error),
      message_zh: "输入参数无效，请检查 BV 号、链接、语言代码或评论参数。",
      code: "VALIDATION_ERROR",
      category: "validation",
      retryable: false,
      user_action_required: true,
      next_steps_en: ["Fix the input arguments and call the MCP tool again."],
      next_steps_zh: ["请修正输入参数后重新调用 MCP 工具。"],
    });
  }

  if (error instanceof BilibiliAPIError && error.code === "COOKIE_EXPIRED") {
    const messageEn = `${CREDENTIAL_EXPIRED_EN} Sign in again using the QR code in setup.`;
    return withCompatibilityNextSteps({
      error: true,
      message: messageEn,
      message_en: messageEn,
      message_zh: "当前 Bilibili 凭据已过期或未登录，请运行 setup 扫码登录。",
      code: "COOKIE_EXPIRED",
      category: "credentials",
      retryable: false,
      user_action_required: true,
      next_steps_en: buildCredentialNextStepsEn(),
      next_steps_zh: buildCredentialNextStepsZh(),
      details: { api_code: "COOKIE_EXPIRED" },
    });
  }

  if (error instanceof NoSubtitleError) {
    const nextStepsEn: string[] = [];
    const nextStepsZh: string[] = [];
    if (!context?.credentialsConfigured) {
      nextStepsEn.push(
        "Sign in to Bilibili first. Many subtitles require login.",
        ...buildCredentialNextStepsEn(),
      );
      nextStepsZh.push(
        "请先登录 Bilibili，许多字幕需要登录后才能获取。",
        ...buildCredentialNextStepsZh(),
      );
    } else if (
      context.asrStatus === "ready" &&
      (context.asrDeviceReadiness === "ready" || context.asrDeviceReadiness === "migration_pending")
    ) {
      nextStepsEn.push("Retry get_video_transcript with fallback_to_asr: true.");
      nextStepsZh.push("请设置 fallback_to_asr: true 后重新调用 get_video_transcript。");
    } else if (context.asrRetiredProvider === "funasr") {
      nextStepsEn.push(RETIRED_FUNASR_GUIDANCE_EN);
      nextStepsZh.push(RETIRED_FUNASR_GUIDANCE_ZH);
    } else {
      nextStepsEn.push(`Run ${CREDENTIAL_SETUP_COMMAND} --asr in a terminal outside MCP to install or repair Managed Local ASR.`);
      nextStepsZh.push(`请在 MCP 外的终端运行 ${CREDENTIAL_SETUP_COMMAND} --asr，安装或修复托管本地 ASR。`);
    }
    if (context?.excludeAiSubtitles) {
      nextStepsEn.push("Bilibili AI subtitles were excluded. Retry with exclude_ai_subtitles: false to allow them.");
      nextStepsZh.push("本次已排除 Bilibili AI 字幕，可设置 exclude_ai_subtitles: false 后重试。");
    }
    if (error.verification?.limitations.includes("tracks_capped")) {
      nextStepsEn.push("More than 3 eligible subtitle tracks were present; specify preferred_lang to inspect a specific language first.");
      nextStepsZh.push("候选字幕轨超过 3 条，可指定 preferred_lang 优先检查目标语言。");
    }
    if (context?.fallbackToDescriptionAvailable) {
      nextStepsEn.push("Retry get_video_transcript with fallback_to_description: true if description fallback is acceptable.");
      nextStepsZh.push("如果接受降级为视频简介，请用 fallback_to_description: true 重新调用 get_video_transcript。");
    }
    return withCompatibilityNextSteps({
      error: true,
      message: "No subtitles are available for this video.",
      message_en: "No subtitles are available for this video.",
      message_zh: "该视频没有可用字幕。",
      code: "SUBTITLE_UNAVAILABLE",
      ...(error.verification && { verification: error.verification }),
      category: "content",
      retryable: false,
      user_action_required: true,
      next_steps_en: nextStepsEn,
      next_steps_zh: nextStepsZh,
    });
  }

  if (error instanceof AsrError) {
    const guidance: Record<
      AsrError["code"],
      { en: string; zh: string; stepsEn: string[]; stepsZh: string[] }
    > = {
      ASR_NOT_READY: {
        en: "Local ASR is not ready.",
        zh: "本地 ASR 尚未就绪。",
        stepsEn: [
          "Run `npx -y @xzxzzx/bilibili-mcp@latest setup --asr` outside MCP to reuse, test or install a local model.",
          "Inspect `npx -y @xzxzzx/bilibili-mcp@latest doctor --json` before retrying.",
        ],
        stepsZh: [
          "请在 MCP 外运行 `npx -y @xzxzzx/bilibili-mcp@latest setup --asr`，可复用已有模型、试跑或安装。",
          "重试前请检查 `npx -y @xzxzzx/bilibili-mcp@latest doctor --json`。",
        ],
      },
      ASR_AUDIO_UNAVAILABLE: {
        en: "A temporary audio-only source is unavailable.",
        zh: "无法获取临时纯音频源。",
        stepsEn: ["Retry later; Bilibili playback URLs are temporary."],
        stepsZh: ["请稍后重试；Bilibili 播放地址是临时的。"],
      },
      ASR_FAKE_IP_DNS: {
        en: "Standard Fake-IP DNS was detected for Bilibili audio media.",
        zh: "检测到 Bilibili 音频媒体域名使用了标准 Fake-IP DNS。",
        stepsEn: [
          "Your proxy DNS returned 198.18.0.0/15 Fake-IP placeholders, not the real public Bilibili audio CDN addresses. Exact addresses can vary by user, domain, cache, and time.",
          "The server stopped the download after the automatic HTTPS connection through your proxy failed. Local, private, and other special-use addresses remain blocked. This is normally not a Cookie, ASR model, BVID, or ordinary temporary playback failure.",
          "Option 1 (recommended): keep TUN and rule mode. In the current active config, add exactly `+.bilivideo.com` and `+.bilivideo.cn` to `fake-ip-filter`, save and reload the config or restart the proxy kernel, then retry ASR.",
          "Option 1 affects only those domains: they return a real IP while other TUN behavior and routing rules remain unchanged.",
          "Option 2: switch to `redir-host` or an equivalent real public IP DNS mode. This changes the proxy client's DNS behavior; apply and reload the change, then retry ASR.",
          "Option 3: leave the network unchanged and use Human Subtitle, Bilibili AI Subtitle, or the video description. Local ASR Transcript will be unavailable.",
          "The AI agent must list these choices and wait for the user's explicit choice. Do not automatically close TUN, edit the proxy config, use public DoH to bypass the user's DNS policy, or blindly retry with unchanged settings.",
          "Do not allowlist 198.18.0.0/15 for arbitrary destinations; automatic compatibility is limited to approved Bilibili HTTPS hosts.",
        ],
        stepsZh: [
          "你的代理 DNS 返回了 198.18.0.0/15 Fake-IP 占位地址，而不是真实的 Bilibili 音频 CDN 公网地址。具体地址会因用户、域名、缓存和时间不同而变化。",
          "通过本机代理自动建立 HTTPS 连接失败，服务已停止下载。本地、私有和其他特殊用途地址仍被拒绝。这通常不是 Cookie、ASR 模型、BVID 或普通的临时播放故障。",
          "方案一（推荐）：保留 TUN 和规则模式。在当前生效的配置中，把精确规则 `+.bilivideo.com` 和 `+.bilivideo.cn` 加入 `fake-ip-filter`，保存并重新加载配置或重启代理内核，然后重试 ASR。",
          "方案一仅让这些域名返回真实 IP，其他 TUN 行为和路由规则保持不变。",
          "方案二：切换到 `redir-host` 或等效的真实公网 IP DNS 模式。这会改变代理客户端的 DNS 行为；应用并重新加载设置后，再重试 ASR。",
          "方案三：不改变网络，改用人工字幕、Bilibili AI 字幕或视频简介；但无法获得本地 ASR 转录。",
          "AI Agent 必须列出这些方案并等待用户明确选择。不要自动关闭 TUN、修改代理配置、使用公共 DoH 绕过用户的 DNS 策略，或在设置不变时盲目重试。",
          "不要对任意目标放行 198.18.0.0/15；自动兼容仅限经过校验的 Bilibili HTTPS 域名。",
        ],
      },
      ASR_LIMIT_EXCEEDED: {
        en: "The selected Part exceeds a bounded ASR safety limit.",
        zh: "所选分集超出了 ASR 安全限制。",
        stepsEn: ["Choose a shorter Part or use native subtitles."],
        stepsZh: ["请选择更短的分集，或使用原生字幕。"],
      },
      ASR_BUSY: {
        en: "Another local ASR transcription is already active.",
        zh: "已有一个本地 ASR 转录正在运行。",
        stepsEn: ["Retry after the active transcription finishes."],
        stepsZh: ["请在当前转录完成后重试。"],
      },
      ASR_TRANSCRIPTION_TIMEOUT: {
        en: "Local ASR exceeded its time limit.",
        zh: "本地 ASR 超过了时间限制。",
        stepsEn: ["Retry later or choose a shorter Part."],
        stepsZh: ["请稍后重试，或选择更短的分集。"],
      },
      ASR_TRANSCRIPTION_FAILED: {
        en: "The managed local ASR process failed.",
        zh: "项目托管的本地 ASR 进程失败。",
        stepsEn: ["Inspect `doctor --json`, then retry without changing the model inside MCP."],
        stepsZh: ["请检查 `doctor --json`，不要在 MCP 调用中切换模型，然后重试。"],
      },
      ASR_BUDGET_EXCEEDED: {
        en: error.details?.budget_seconds !== undefined
          ? error.details.active_speech_seconds !== undefined
            ? `Detected active speech (${error.details.active_speech_seconds}s) exceeds the ${error.details.budget_seconds}-second Smart mode budget.`
            : `Automatic local ASR exceeds the ${error.details.budget_seconds}-second Smart mode budget.`
          : "Automatic local ASR exceeds the Smart mode budget.",
        zh: error.details?.budget_seconds !== undefined
          ? error.details.active_speech_seconds !== undefined
            ? `检测到有效语音时长（${error.details.active_speech_seconds} 秒）超出 Smart 模式 ${error.details.budget_seconds} 秒预算。`
            : `本次自动转录超出 Smart 模式 ${error.details.budget_seconds} 秒预算。`
          : "本次自动转录超出 Smart 模式预算。",
        stepsEn: [
          "Ask the user before retrying get_video_transcript with fallback_to_asr: true. Hard limits still apply.",
          error.details?.suggested_chapters?.length
            ? "Request a narrower start_seconds / end_seconds interval from details.suggested_chapters, or use get_video_info for subtitles or description."
            : error.details?.suggested_ranges?.length
              ? "Request a narrower start_seconds / end_seconds interval from details.suggested_ranges, or use get_video_info for subtitles or description."
              : "Request a narrower start_seconds / end_seconds interval with a compatible model, or use get_video_info for subtitles or description.",
        ],
        stepsZh: [
          "请先征得用户明确同意，再用 fallback_to_asr: true 重试 get_video_transcript。资源硬上限仍生效。",
          error.details?.suggested_chapters?.length
            ? "可从 details.suggested_chapters 中选择章节，用 start_seconds 和 end_seconds 缩小识别区间，或用 get_video_info 只读字幕或简介。"
            : error.details?.suggested_ranges?.length
              ? "可从 details.suggested_ranges 中选择分段，用 start_seconds 和 end_seconds 缩小识别区间，或用 get_video_info 只读字幕或简介。"
              : "可用 start_seconds 和 end_seconds 缩小识别区间，或用 get_video_info 只读字幕或简介。",
        ],
      },
      ASR_RANGE_UNSUPPORTED: {
        en: "The selected provider requires the entire audio for recognition.",
        zh: "当前转录方式无法只识别指定区间。未下载音频。",
        stepsEn: ["Select faster-whisper in setup --asr, or explicitly request the whole Part before querying its cached speech segments."],
        stepsZh: ["请用 setup --asr 切换到 faster-whisper，或经用户同意先转录完整分集，再从缓存的语音分段中查询。"],
      },
      ASR_TIMING_UNSUPPORTED: {
        en: "This provider cannot locate speech precisely.",
        zh: "当前转录方式无法定位到具体语句。",
        stepsEn: ["Request plain text without timestamps, range or search, or choose a speech-timed model in setup --asr."],
        stepsZh: ["请取消时间戳、区间和关键词搜索，或用 setup --asr 切换到支持语音分段的模型。"],
      },
      ASR_OUTPUT_INVALID: {
        en: "The managed local ASR process returned invalid bounded output.",
        zh: "项目托管的本地 ASR 进程返回了无效的有界输出。",
        stepsEn: ["Run `doctor --json` and report the error if it repeats."],
        stepsZh: ["请运行 `doctor --json`；如反复出现，请反馈该错误。"],
      },
    };
    const selected = error.code === "ASR_NOT_READY" && error.reason === "retired_funasr"
      ? {
          en: RETIRED_FUNASR_GUIDANCE_EN,
          zh: RETIRED_FUNASR_GUIDANCE_ZH,
          stepsEn: [
            RETIRED_FUNASR_GUIDANCE_EN,
            "Inspect `npx -y @xzxzzx/bilibili-mcp@latest doctor --json` before retrying.",
          ],
          stepsZh: [
            RETIRED_FUNASR_GUIDANCE_ZH,
            "重试前请检查 `npx -y @xzxzzx/bilibili-mcp@latest doctor --json`。",
          ],
        }
      : guidance[error.code];
    const fakeIpDns = error.code === "ASR_FAKE_IP_DNS";
    return withCompatibilityNextSteps({
      error: true,
      message: selected.en,
      message_en: selected.en,
      message_zh: selected.zh,
      code: error.code,
      category: fakeIpDns ? "network" : "runtime",
      retryable: fakeIpDns ? false : error.retryable,
      user_action_required: fakeIpDns || error.code === "ASR_TIMING_UNSUPPORTED" || error.code === "ASR_RANGE_UNSUPPORTED" || error.code === "ASR_NOT_READY" ||
        error.code === "ASR_LIMIT_EXCEEDED" || error.code === "ASR_BUDGET_EXCEEDED",
      next_steps_en: selected.stepsEn,
      next_steps_zh: selected.stepsZh,
      ...(error.details && { details: error.details }),
    });
  }

  if (error instanceof ShortLinkFakeIpDnsError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "The automatic HTTPS connection to b23.tv through standard Fake-IP failed.",
      message_en: "The automatic HTTPS connection to b23.tv through standard Fake-IP failed.",
      message_zh: "通过标准 Fake-IP 自动连接 b23.tv 失败。",
      code: "SHORT_LINK_FAKE_IP_DNS",
      category: "network",
      retryable: false,
      user_action_required: true,
      next_steps_en: [
        "Keep TUN and rule mode. Add `+.b23.tv` to the active proxy config's `fake-ip-filter`, then reload it and retry the short link.",
        "Alternatively, use the video's BV ID or full video URL, or switch your proxy to real-IP DNS mode.",
        "Wait for the user's explicit choice. Do not change proxy settings, bypass DNS policy, disable TLS verification, or retry unchanged settings automatically.",
      ],
      next_steps_zh: [
        "保留 TUN 和规则模式，在当前生效的代理配置的 `fake-ip-filter` 中添加 `+.b23.tv`，重新加载后重试短链。",
        "也可直接使用 BV 号或完整视频链接，或切换代理至真实 IP DNS 模式。",
        "等待用户明确选择；不要自动修改代理设置、绕过 DNS 策略、关闭 TLS 证书校验或在配置不变时盲目重试。",
      ],
    });
  }

  if (error instanceof TimeoutError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "The Bilibili request timed out.",
      message_en: "The Bilibili request timed out.",
      message_zh: "请求 Bilibili 超时。",
      code: "NETWORK_TIMEOUT",
      category: "network",
      retryable: true,
      user_action_required: false,
      next_steps_en: [
        "Retry later.",
        "Check local network, proxy, firewall, or VPN settings if the problem repeats.",
      ],
      next_steps_zh: [
        "请稍后重试。",
        "如果超时问题反复出现，请检查本机网络、代理、防火墙或 VPN 设置。",
      ],
      details: { timeout_ms: error.timeoutMs },
    });
  }

  if (error instanceof ResourceLimitError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "The request exceeded a local safety limit.",
      message_en: "The request exceeded a local safety limit.",
      message_zh: "请求超出了本地安全限制。",
      code: "RESOURCE_LIMIT_EXCEEDED",
      category: "resource",
      retryable: true,
      user_action_required: false,
      next_steps_en: [
        "Reduce request concurrency or requested output size, then retry.",
      ],
      next_steps_zh: ["请降低请求并发量或请求的输出规模后重试。"],
    });
  }

  if (error instanceof UpstreamResponseError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "The remote service returned an invalid bounded response.",
      message_en: "The remote service returned an invalid bounded response.",
      message_zh: "远程服务返回了无效或超出格式约束的响应。",
      code: "UPSTREAM_RESPONSE_INVALID",
      category: "api",
      retryable: false,
      user_action_required: false,
      next_steps_en: ["Retry later if the upstream response was temporary."],
      next_steps_zh: ["如果上游响应异常是临时问题，请稍后重试。"],
    });
  }

  if (error instanceof UpstreamRiskControlError) {
    const wait = error.retryAfterSeconds;
    const messages = {
      risk_352: [
        "Bilibili requested a risk-control challenge (-352).",
        "Bilibili 返回了风控验证（-352）。",
      ],
      http_412: [
        "Bilibili blocked this request (HTTP 412).",
        "Bilibili 拦截了这次请求（HTTP 412）。",
      ],
      cooldown: [
        `Bilibili ${error.endpointFamily} requests are cooling down. Wait at least ${wait} seconds.`,
        `Bilibili ${error.endpointFamily} 请求正在冷却，请至少等待 ${wait} 秒。`,
      ],
    } satisfies Record<UpstreamRiskControlError["causeKind"], [string, string]>;
    const [messageEn, messageZh] = messages[error.causeKind];
    return withCompatibilityNextSteps({
      error: true,
      message: messageEn,
      message_en: messageEn,
      message_zh: messageZh,
      code: "UPSTREAM_RISK_CONTROL",
      category: "rate_limit",
      retryable: false,
      user_action_required: true,
      next_steps_en: wait !== undefined
        ? [`Wait at least ${wait} seconds before trying this endpoint family again.`]
        : error.causeKind === "risk_352"
          ? ["Pause automated calls. If login needs attention, sign in again with setup."]
          : ["Pause automated calls and try later from a stable connection."],
      next_steps_zh: wait !== undefined
        ? [`至少等待 ${wait} 秒，再尝试调用该类接口。`]
        : error.causeKind === "risk_352"
          ? ["暂停自动调用。如需重新登录，请运行 setup。"]
          : ["暂停自动调用，稍后在稳定的网络环境下重试。"],
      details: {
        endpoint_family: error.endpointFamily,
        ...(error.apiCode === undefined ? {} : { api_code: error.apiCode }),
        ...(error.statusCode === undefined ? {} : { status_code: error.statusCode }),
        ...(wait === undefined ? {} : { retry_after_seconds: wait }),
      },
    });
  }

  if (error instanceof NetworkError) {
    const rateLimited = error.statusCode === 429;
    return withCompatibilityNextSteps({
      error: true,
      message: rateLimited
        ? "Bilibili API rate limit reached."
        : "Network request failed.",
      message_en: rateLimited
        ? "Bilibili API rate limit reached."
        : "Network request failed.",
      message_zh: rateLimited
        ? "Bilibili API 访问频率受限。"
        : "网络请求失败。",
      code: rateLimited ? "API_RATE_LIMITED" : "NETWORK_ERROR",
      category: rateLimited ? "rate_limit" : "network",
      retryable: error.statusCode !== 412,
      user_action_required: rateLimited || error.statusCode === 412,
      next_steps_en: rateLimited
        ? [
            "Wait and retry later.",
            "Reduce request frequency or increase BILIBILI_RATE_LIMIT_MS if running many calls.",
          ]
        : [
            "Retry later.",
            "Check local network, proxy, firewall, or VPN settings if the problem repeats.",
          ],
      next_steps_zh: rateLimited
        ? [
            "请等待一段时间后重试。",
            "如果连续调用较多，请降低调用频率，或调大 BILIBILI_RATE_LIMIT_MS。",
          ]
        : [
            "稍后重试。",
            "如果问题反复出现，请检查本机网络、代理、防火墙或 VPN 设置。",
          ],
      details: { status_code: error.statusCode },
    });
  }

  if (error instanceof BilibiliAPIError && error.code === "ACCESS_DENIED") {
    return withCompatibilityNextSteps({
      error: true,
      message: "Bilibili denied access to this resource.",
      message_en: "Bilibili denied access to this resource.",
      message_zh: "Bilibili 拒绝访问该资源。",
      code: "ACCESS_DENIED",
      category: "access",
      retryable: false,
      user_action_required: true,
      next_steps_en: [
        "Check whether the requested Bilibili resource (such as a video or Favorite Folder) is private, restricted, removed, or requires a logged-in account.",
        "Run the credential check if you expected this account to have access.",
      ],
      next_steps_zh: [
        "请检查所请求的 Bilibili 资源（如视频或收藏夹）是否为私密、受限、已下架，或需要登录账号访问。",
        "如果你认为当前账号应有权限，请先运行凭据检查。",
      ],
      details: { api_code: error.code, status_code: error.statusCode },
    });
  }

  if (error instanceof PaidVideoError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "This video appears to require paid access.",
      message_en: "This video appears to require paid access.",
      message_zh: "该视频可能需要付费、会员或额外权限。",
      code: "PAID_VIDEO",
      category: "access",
      retryable: false,
      user_action_required: true,
      next_steps_en: [
        "Open the video in Bilibili and confirm whether it requires purchase, membership, or account-specific permission.",
        "This MCP cannot bypass paid or restricted access.",
      ],
      next_steps_zh: [
        "请在 Bilibili 中打开视频，确认是否需要购买、会员或账号权限。",
        "本 MCP 不会绕过付费或受限访问。",
      ],
    });
  }

  if (error instanceof CommentsDisabledError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "Comments are disabled or restricted for this video.",
      message_en: "Comments are disabled or restricted for this video.",
      message_zh: "该视频评论已关闭或访问受限。",
      code: "COMMENTS_DISABLED",
      category: "content",
      retryable: false,
      user_action_required: false,
      next_steps_en: [
        "Use transcript or metadata tools instead.",
        "Open the video in Bilibili to confirm whether comments are visible in the official UI.",
      ],
      next_steps_zh: [
        "可以改用字幕或元数据工具。",
        "也可以在 Bilibili 官方页面确认评论是否可见。",
      ],
    });
  }

  if (error instanceof BilibiliAPIError) {
    return withCompatibilityNextSteps({
      error: true,
      message: "Bilibili API returned an error.",
      message_en: "Bilibili API returned an error.",
      message_zh: "Bilibili API 返回错误。",
      code: "BILIBILI_API_ERROR",
      category: "api",
      retryable: false,
      user_action_required: false,
      next_steps_en: [
        "Retry later if this looks temporary.",
        "If the problem repeats, include the error code when reporting the issue.",
      ],
      next_steps_zh: [
        "如果看起来是临时问题，请稍后重试。",
        "如果问题反复出现，反馈时请带上错误代码。",
      ],
      details: { api_code: error.code, status_code: error.statusCode },
    });
  }

  return withCompatibilityNextSteps({
    error: true,
    message: "An internal error occurred.",
    message_en: "An internal error occurred.",
    message_zh: "发生未知错误。",
    code: "UNKNOWN_ERROR",
    category: "unknown",
    retryable: false,
    user_action_required: false,
    next_steps_en: [
      "Retry later.",
      "If the problem repeats, report the error message without including credentials.",
    ],
    next_steps_zh: [
      "请稍后重试。",
      "如果问题反复出现，请反馈错误信息，但不要包含 Cookie 或其他凭据。",
    ],
  });
}
