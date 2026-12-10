import fs from "fs";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ASR_MODEL_SPECS, ASR_PINNED_RUNTIME, deriveAsrPaths, writeAsrState } from "../src/asr/state.js";
import { buildDoctorStatus } from "../src/cli.js";
import { getMcpHandler } from "./helpers/mcp.js";
import { credentialManager } from "../src/utils/credentials.js";

const fixture = vi.hoisted(() => ({ home: "" }));

vi.mock("os", async (importOriginal) => {
  const [os, { mkdtempSync }, { join }] = await Promise.all([
    importOriginal<typeof import("os")>(),
    import("node:fs"),
    import("node:path"),
  ]);
  const home = mkdtempSync(join(os.tmpdir(), "bilibili-credential-tools-"));
  fixture.home = home;
  return { ...os, default: { ...os.default, homedir: () => home } };
});

const { checkLoginStatus } = vi.hoisted(() => ({
  checkLoginStatus: vi.fn(async () => ({ isLogin: false })),
}));

vi.mock("../src/bilibili/http.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/bilibili/http.js")>(),
  checkLoginStatus,
}));

afterAll(() => {
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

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
    checkLoginStatus.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    credentialManager.clearCredentials();
    vi.unstubAllEnvs();
    fs.rmSync(path.join(fixture.home, ".bilibili-mcp"), { recursive: true, force: true });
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
    const response = await callTool("check_bilibili_credentials");
    const payload = JSON.parse(response.content[0].text);

    expect(response.isError).toBeUndefined();
    expect(payload.configured).toBe(false);
    expect(payload.source).toBe("none");
    expect(payload.logged_in).toBe(false);
    expect(payload.shadowed_sources).toEqual([]);
    expect(payload.asr).toEqual({
      status: "not_installed",
      model: null,
      device: null,
      compute_type: null,
      device_readiness: "not_ready",
      migration_status: null,
      failure_category: null,
    });
    expect(checkLoginStatus).not.toHaveBeenCalled();
    expect(payload.next_steps).toContain(
      "Run: npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
    expect(payload.next_steps_en).toEqual(payload.next_steps);
    expect(payload.next_steps_zh).toContain(
      "运行：npx -y @xzxzzx/bilibili-mcp@latest setup",
    );
  });

  it.each([false, true])("reports shadowing independently of live login (%s)", async (loggedIn) => {
    credentialManager.saveToFile({
      sessdata: "synthetic-global-sessdata",
      bili_jct: "synthetic-global-jct",
      dedeuserid: "264853197",
      expiresAt: Date.now() + 60_000,
    });
    vi.stubEnv("BILIBILI_SESSDATA", "synthetic-env-sessdata");
    vi.stubEnv("BILIBILI_BILI_JCT", "synthetic-env-jct");
    vi.stubEnv("BILIBILI_DEDEUSERID", "719358462");
    checkLoginStatus.mockResolvedValueOnce({ isLogin: loggedIn });

    const response = await callTool("check_bilibili_credentials");
    const { text } = response.content[0];
    const payload = JSON.parse(text);

    expect(response.isError).toBeUndefined();
    expect(checkLoginStatus).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({
      configured: true,
      source: "env",
      logged_in: loggedIn,
      shadowed_sources: ["global_config"],
    });
    expect(payload.next_steps).toEqual(payload.next_steps_en);
    expect(payload.next_steps_en[0]).toMatch(/Credential Shadowing.*environment variables.*\.env.*global_config/);
    expect(payload.next_steps_zh[0]).toMatch(/凭据遮蔽.*环境变量.*\.env.*global_config/);
    expect(payload.security_notes).toEqual(payload.security_notes_en);
    expect(payload.security_notes_en[0]).toContain("raw Cookie values");
    expect(payload.security_notes_zh[0]).toContain("原始 Cookie 值");
    expect(text).not.toMatch(/synthetic-(env|global)-(sessdata|jct)|264853197|719358462/i);
  });

  it.each(["incomplete", "legacy", "cpu", "cuda"] as const)(
    "matches doctor for %s ASR state without logging in or modifying state",
    async (kind) => {
      const paths = deriveAsrPaths();
      expect(paths.root).toBe(path.join(fixture.home, ".bilibili-mcp", "asr"));
      if (kind === "incomplete") {
        fs.mkdirSync(paths.root, { recursive: true });
        fs.writeFileSync(paths.stateFile, "{invalid");
      } else {
        const bin = path.join(paths.venv, process.platform === "win32" ? "Scripts" : "bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, process.platform === "win32" ? "python.exe" : "python"), "");
        fs.mkdirSync(paths.model);
        for (const file of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) {
          fs.writeFileSync(path.join(paths.model, file), "");
        }
        if (kind === "legacy") {
          const { repository, revision } = ASR_MODEL_SPECS[1];
          fs.writeFileSync(paths.stateFile, JSON.stringify({
            kind: "ready", version: 1, runtime: ASR_PINNED_RUNTIME, model: repository, revision,
          }));
        } else {
          writeAsrState(paths.stateFile, "tiny", kind === "cpu"
            ? { executionProfile: { device: "cpu", computeType: "int8" }, failureCategory: "no_nvidia_gpu" }
            : { executionProfile: { device: "cuda", computeType: "float16" } });
        }
      }
      const before = fs.readFileSync(paths.stateFile, "utf8");
      const response = await callTool("check_bilibili_credentials");
      const payload = JSON.parse(response.content[0].text);

      expect(response.isError).toBeUndefined();
      expect(checkLoginStatus).not.toHaveBeenCalled();
      expect(payload.logged_in).toBe(false);
      expect(payload.asr.status).toBe(kind === "incomplete" ? "incomplete" : "ready");
      expect(payload.asr.device_readiness).toBe(
        kind === "legacy" ? "migration_pending" : kind === "incomplete" ? "not_ready" : "ready",
      );
      expect(payload.asr).toEqual(buildDoctorStatus().asr);
      expect(fs.readFileSync(paths.stateFile, "utf8")).toBe(before);
    },
  );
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
