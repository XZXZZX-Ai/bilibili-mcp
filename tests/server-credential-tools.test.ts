import fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMcpHandler } from "./helpers/mcp.js";
import { credentialManager, GLOBAL_CONFIG_FILE } from "../src/utils/credentials.js";

function hideGlobalCredentialConfig() {
  const stat = fs.statSync.bind(fs);
  vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
    if (file === GLOBAL_CONFIG_FILE) throw new Error("synthetic missing credential file");
    return stat(file, options);
  });
}

function getCallToolHandler() {
  return getMcpHandler<
    {
      method: "tools/call";
      jsonrpc: "2.0";
      id: number;
      params: { name: string; arguments?: Record<string, unknown> };
    },
    {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    }
  >("tools/call");
}

async function callTool(name: string) {
  const handler = getCallToolHandler();
  return handler({
    method: "tools/call",
    jsonrpc: "2.0",
    id: 1,
    params: { name, arguments: {} },
  });
}

describe("credential MCP tools", () => {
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

  it("returns setup instructions as JSON text", async () => {
    const response = await callTool("get_credential_setup_instructions");
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBeUndefined();
    expect(payload.recommended_commands).toContain(
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(payload.summary).toMatch(/without restarting the MCP client.*environment variables/i);
    expect(payload.security_notes_en.join(" ")).toContain(
      "Do not paste Cookie values",
    );
    expect(payload.security_notes_zh.join(" ")).toContain(
      "不要把 Cookie 值粘贴到 MCP 客户端配置文件中",
    );
    expect(JSON.stringify(payload)).not.toContain("SESSDATA=");
  });

  it("returns safe credential status when credentials are missing", async () => {
    hideGlobalCredentialConfig();

    const response = await callTool("check_bilibili_credentials");
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBeUndefined();
    expect(payload.configured).toBe(false);
    expect(payload.source).toBe("none");
    expect(payload.logged_in).toBe(false);
    expect(payload.next_steps).toContain(
      "Run: npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(payload.next_steps_en).toEqual(payload.next_steps);
    expect(payload.next_steps_zh).toContain(
      "运行：npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
  });
});

describe("credential next_steps in error payloads", () => {
  it("credential setup instructions include the exact next_steps used by errors", async () => {
    const response = await callTool("get_credential_setup_instructions");
    const payload = JSON.parse(response.content[0].text);

    expect(payload.recommended_commands).toEqual([
      "npx -y @xzxzzx/bilibili-mcp@latest setup",
      "npx -y @xzxzzx/bilibili-mcp@latest check",
    ]);
    expect(payload.security_notes_zh).toContain(
      "不要把 Cookie 值粘贴到 MCP 客户端配置文件中。",
    );
  });
});

describe("package update MCP tool", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns safe @latest update guidance", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ version: "9.9.9" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const response = await callTool("check_mcp_update");
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBeUndefined();
    expect(payload.latest_version).toBe("9.9.9");
    expect(payload.update_available).toBe(true);
    expect(payload.recommended_mcp_config.args).toEqual([
      "-y",
      "@xzxzzx/bilibili-mcp@latest",
    ]);
    expect(payload.notes_en.join(" ")).toContain("Use the @latest MCP config");
    expect(payload.notes_zh.join(" ")).toContain("建议在 MCP 配置中使用 @latest");
    expect(payload.update_commands).toMatchObject({
      npx_config: "npx -y @xzxzzx/bilibili-mcp@latest config",
      npx_setup: "npx -y @xzxzzx/bilibili-mcp@latest setup",
    });
    expect(JSON.stringify(payload)).not.toContain("SESSDATA=");
  });
});
