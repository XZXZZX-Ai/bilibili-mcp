import {
  RETIRED_FUNASR_GUIDANCE_EN,
  RETIRED_FUNASR_GUIDANCE_ZH,
  type LocalAsrSummary,
} from "../asr/state.js";
import { activeAsrSummary } from "../asr/provider.js";
import { credentialManager, type CredentialSource } from "./credentials.js";

export type { CredentialSource };

export interface CredentialSetupInstructions {
  title: "Bilibili credential setup";
  title_zh: "Bilibili 凭证配置";
  summary: string;
  summary_zh: string;
  recommended_commands: string[];
  global_install_commands: string[];
  required_cookie_fields: ["SESSDATA", "bili_jct", "DedeUserID"];
  security_notes: string[];
  security_notes_en: string[];
  security_notes_zh: string[];
}

export interface CredentialStatus {
  configured: boolean;
  source: CredentialSource;
  logged_in: boolean;
  shadowed_sources: Exclude<CredentialSource, "none">[];
  asr: LocalAsrSummary;
  next_steps: string[];
  next_steps_en: string[];
  next_steps_zh: string[];
  security_notes: string[];
  security_notes_en: string[];
  security_notes_zh: string[];
}

export const CREDENTIAL_SETUP_COMMAND = "npx -y @xzxzzx/bilibili-mcp@latest setup";
const credentialCheckCommand = "npx -y @xzxzzx/bilibili-mcp@latest check";
export const CREDENTIAL_SETUP_EN = "Scan the QR code with the Bilibili app, or use the manual Cookie option.";
export const CREDENTIAL_SETUP_ZH = "推荐用哔哩哔哩 App 扫码，也可以手动输入 Cookie。";
export const CREDENTIAL_RELOAD_EN = "Credentials saved to the local global_config take effect automatically without restarting the MCP client, unless environment variables override them.";
export const CREDENTIAL_RELOAD_ZH = "保存在本机 global_config 的凭据会自动生效，无需重启 MCP 客户端，除非被环境变量覆盖。";
export const CREDENTIAL_EXPIRED_EN = "Current Bilibili credentials are expired or not logged in.";
export const CREDENTIAL_EXPIRED_RECOVERY_EN = `Run ${CREDENTIAL_SETUP_COMMAND}. ${CREDENTIAL_SETUP_EN} ${CREDENTIAL_RELOAD_EN} If you use environment variables, update them. Then run ${credentialCheckCommand}.`;

const credentialNextStepsEn = [
  `Run: ${CREDENTIAL_SETUP_COMMAND}`,
  CREDENTIAL_SETUP_EN,
  CREDENTIAL_RELOAD_EN,
  `Then run: ${credentialCheckCommand}`,
  "Do not paste Cookie values into MCP client config files.",
];

const credentialNextStepsZh = [
  `运行：${CREDENTIAL_SETUP_COMMAND}`,
  CREDENTIAL_SETUP_ZH,
  CREDENTIAL_RELOAD_ZH,
  `然后运行：${credentialCheckCommand}`,
  "不要把 Cookie 值粘贴到 MCP 客户端配置文件中。",
];

const credentialSecurityNotesEn = [
  "Do not paste Cookie values into MCP client config files.",
  "Do not share Cookie values in chats, issues, PRs, logs, or tests.",
  "Use the CLI helper, environment variables, or local deployment secrets.",
];

const credentialSecurityNotesZh = [
  "不要把 Cookie 值粘贴到 MCP 客户端配置文件中。",
  "不要在聊天、Issue、PR、日志或测试中分享 Cookie 值。",
  "请使用 CLI 助手、环境变量或本地部署密钥管理凭证。",
];

export function buildCredentialSetupInstructions(): CredentialSetupInstructions {
  return {
    title: "Bilibili credential setup",
    title_zh: "Bilibili 凭证配置",
    summary: `Run setup to sign in for Bilibili subtitles, transcripts, and comments. ${CREDENTIAL_SETUP_EN} ${CREDENTIAL_RELOAD_EN}`,
    summary_zh: `运行 setup 登录，以便获取 Bilibili 字幕、转录和评论。${CREDENTIAL_SETUP_ZH}${CREDENTIAL_RELOAD_ZH}`,
    recommended_commands: [CREDENTIAL_SETUP_COMMAND, credentialCheckCommand],
    global_install_commands: [
      "bilibili-mcp setup",
      "bilibili-mcp check",
    ],
    required_cookie_fields: ["SESSDATA", "bili_jct", "DedeUserID"],
    security_notes: credentialSecurityNotesEn,
    security_notes_en: credentialSecurityNotesEn,
    security_notes_zh: credentialSecurityNotesZh,
  };
}

export function buildCredentialNextSteps(): string[] {
  return credentialNextStepsEn;
}

export function buildCredentialNextStepsEn(): string[] {
  return credentialNextStepsEn;
}

export function buildCredentialNextStepsZh(): string[] {
  return credentialNextStepsZh;
}

export function hasSecretLikeValue(value: string): boolean {
  return /SESSDATA=|bili_jct=|DedeUserID=|BILIBILI_SESSDATA=|BILIBILI_BILI_JCT=|BILIBILI_DEDEUSERID=/i.test(
    value,
  );
}

export async function buildCredentialStatus(
  checkLoginStatus: () => Promise<{ isLogin: boolean }>,
  readLocalAsrSummary: () => LocalAsrSummary = activeAsrSummary,
): Promise<CredentialStatus> {
  const source = credentialManager.getCredentialSource();
  const configured = source !== "none";
  const shadowedSources = credentialManager.getShadowedSources();
  const asr = readLocalAsrSummary();
  const logged_in = configured
    ? (await checkLoginStatus()).isLogin
    : false;
  const nextStepsEn = logged_in ? [] : [...buildCredentialNextStepsEn()];
  const nextStepsZh = logged_in ? [] : [...buildCredentialNextStepsZh()];
  if (shadowedSources.length > 0) {
    nextStepsEn.unshift(
      "Credential Shadowing detected. Credentials from the MCP process environment variables or project .env override the global_config login. Update or remove the overriding credentials, then check again.",
    );
    nextStepsZh.unshift(
      "检测到凭据遮蔽（Credential Shadowing）。MCP 进程的环境变量或项目 .env 中的凭据覆盖了 global_config 登录。请更新或移除覆盖它的凭据，再重新检查。",
    );
  }
  if (asr.retired_provider === "funasr") {
    nextStepsEn.push(RETIRED_FUNASR_GUIDANCE_EN);
    nextStepsZh.push(RETIRED_FUNASR_GUIDANCE_ZH);
  }

  return {
    configured,
    source,
    logged_in,
    shadowed_sources: shadowedSources,
    asr,
    next_steps: nextStepsEn,
    next_steps_en: nextStepsEn,
    next_steps_zh: nextStepsZh,
    security_notes: [
      "This response never includes raw Cookie values.",
      "Configure credentials outside MCP client config files.",
    ],
    security_notes_en: [
      "This response never includes raw Cookie values.",
      "Configure credentials outside MCP client config files.",
    ],
    security_notes_zh: [
      "此响应永远不会包含原始 Cookie 值。",
      "请在 MCP 客户端配置文件之外配置凭证。",
    ],
  };
}
