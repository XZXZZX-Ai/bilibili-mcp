import fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildCredentialSetupInstructions,
  buildCredentialNextSteps,
  buildCredentialNextStepsEn,
  buildCredentialNextStepsZh,
  hasSecretLikeValue,
  buildCredentialStatus,
} from "../src/utils/credential-guidance.js";
import { credentialManager, GLOBAL_CONFIG_FILE } from "../src/utils/credentials.js";

function hideGlobalCredentialConfig() {
  const stat = fs.statSync.bind(fs);
  vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
    if (file === GLOBAL_CONFIG_FILE) throw new Error("synthetic missing credential file");
    return stat(file, options);
  });
}

describe("credential guidance", () => {
  it("returns actionable setup commands for agent installers", () => {
    const result = buildCredentialSetupInstructions();

    expect(result.title).toBe("Bilibili credential setup");
    expect(result.title_zh).toBe("Bilibili 凭证配置");
    expect(result.recommended_commands[0]).toBe(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(result.global_install_commands).toEqual(["bilibili-mcp setup", "bilibili-mcp check"]);
    expect(result.summary).toMatch(/QR code.*manual Cookie/i);
    expect(result.summary).toMatch(/without restarting the MCP client.*environment variables/i);
    expect(result.summary_zh).toMatch(/扫码.*手动.*无需重启 MCP 客户端.*环境变量/);
    expect(result.recommended_commands).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest check",
    );
    expect(result.required_cookie_fields).toEqual([
      "SESSDATA",
      "bili_jct",
      "DedeUserID",
    ]);
    expect(result.security_notes.join(" ")).toContain(
      "Do not paste Cookie values into MCP client config",
    );
    expect(result.security_notes_en.join(" ")).toContain(
      "Do not paste Cookie values into MCP client config",
    );
    expect(result.security_notes_zh.join(" ")).toContain(
      "不要把 Cookie 值粘贴到 MCP 客户端配置文件中",
    );
  });

  it("returns reusable next steps for credential errors", () => {
    expect(buildCredentialNextSteps()[0]).toContain("npx -y @xzxzzx/bilibili-mcp@latest setup");
    expect(buildCredentialNextSteps().join(" ")).toMatch(/QR code.*without restarting the MCP client.*environment variables/i);
    expect(buildCredentialNextSteps()).toContain("Then run: npx -y @xzxzzx/bilibili-mcp@latest check");
    expect(buildCredentialNextStepsEn()).toEqual(buildCredentialNextSteps());
    expect(buildCredentialNextStepsZh()[0]).toContain("npx -y @xzxzzx/bilibili-mcp@latest setup");
    expect(buildCredentialNextStepsZh().join(" ")).toMatch(/扫码.*无需重启 MCP 客户端.*环境变量/);
  });

  it("does not include secret-looking Cookie values", () => {
    const result = JSON.stringify(buildCredentialSetupInstructions());

    expect(hasSecretLikeValue(result)).toBe(false);
    expect(result).not.toContain("your_sessdata");
    expect(result).not.toContain("bili_jct=");
    expect(result).not.toContain("SESSDATA=");
  });
});

describe("credential status", () => {
  const asr = {
    status: "ready",
    model: "base",
    device: null,
    compute_type: null,
    device_readiness: "migration_pending",
    migration_status: "pending",
    failure_category: null,
  } as const;
  const readLocalAsrSummary = () => asr;

  beforeEach(() => {
    vi.stubEnv("BILIBILI_SESSDATA", undefined);
    vi.stubEnv("BILIBILI_BILI_JCT", undefined);
    vi.stubEnv("BILIBILI_DEDEUSERID", undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    credentialManager.clearCredentials();
    vi.unstubAllEnvs();
  });

  it("reports none when no credentials are configured", async () => {
    hideGlobalCredentialConfig();

    const checkLoginStatus = vi.fn(async () => ({ isLogin: true }));
    const result = await buildCredentialStatus(checkLoginStatus, readLocalAsrSummary);

    expect(result.configured).toBe(false);
    expect(result.source).toBe("none");
    expect(result.logged_in).toBe(false);
    expect(result.shadowed_sources).toEqual([]);
    expect(result.asr).toEqual(asr);
    expect(checkLoginStatus).not.toHaveBeenCalled();
    expect(result.next_steps).toContain(
      "Run: npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(result.next_steps_en).toEqual(result.next_steps);
    expect(result.next_steps_zh).toContain(
      "运行：npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(result.security_notes_zh).toContain(
      "此响应永远不会包含原始 Cookie 值。",
    );
  });

  it("reports env without exposing Cookie values", async () => {
    hideGlobalCredentialConfig();
    process.env.BILIBILI_SESSDATA = "secret-sessdata";
    process.env.BILIBILI_BILI_JCT = "secret-jct";
    process.env.BILIBILI_DEDEUSERID = "123456789";

    const result = await buildCredentialStatus(async () => ({ isLogin: true }), readLocalAsrSummary);
    const serialized = JSON.stringify(result);

    expect(result.configured).toBe(true);
    expect(result.source).toBe("env");
    expect(result.logged_in).toBe(true);
    expect(result.shadowed_sources).toEqual([]);
    expect(result.next_steps).toEqual([]);
    expect(result.next_steps_en).toEqual([]);
    expect(result.next_steps_zh).toEqual([]);
    expect(serialized).not.toContain("secret-sessdata");
    expect(serialized).not.toContain("secret-jct");
    expect(serialized).not.toContain("123456789");
  });

  it("surfaces bilingual retirement guidance when legacy Fun-ASR-Nano is detected", async () => {
    hideGlobalCredentialConfig();
    process.env.BILIBILI_SESSDATA = "secret-sessdata";
    process.env.BILIBILI_BILI_JCT = "secret-jct";
    process.env.BILIBILI_DEDEUSERID = "123456789";

    const { RETIRED_FUNASR_GUIDANCE_EN, RETIRED_FUNASR_GUIDANCE_ZH } = await import("../src/asr/state.js");
    const result = await buildCredentialStatus(async () => ({ isLogin: true }), () => ({
      retired_provider: "funasr",
      status: "incomplete",
      model: null,
      device: null,
      compute_type: null,
      device_readiness: "not_ready",
      migration_status: null,
      failure_category: null,
      guidance_en: RETIRED_FUNASR_GUIDANCE_EN,
      guidance_zh: RETIRED_FUNASR_GUIDANCE_ZH,
    }));

    expect(result.logged_in).toBe(true);
    expect(result.next_steps_en).toEqual([RETIRED_FUNASR_GUIDANCE_EN]);
    expect(result.next_steps_zh).toEqual([RETIRED_FUNASR_GUIDANCE_ZH]);
  });
});
