import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");
const DIST_CLI = path.join(REPO_ROOT, "dist", "cli.js");
const COMMAND_TIMEOUT_MS = 15_000;
const EXPECTED_TOOLS = 12;

function parseArgs(argv) {
  let maxToolsBytes = 16_000;
  let proofPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--max-tools-bytes") {
      const raw = argv[i + 1];
      if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
        throw new Error("--max-tools-bytes requires a positive integer");
      }
      maxToolsBytes = Number.parseInt(raw, 10);
      i += 1;
    } else if (arg === "--proof") {
      const raw = argv[i + 1];
      if (!raw) {
        throw new Error("--proof requires a file path");
      }
      proofPath = path.resolve(raw);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { maxToolsBytes, proofPath };
}

function buildIsolatedEnv(isolatedDir) {
  const env = {};
  for (const key of ["PATH", "Path", "SystemRoot", "PATHEXT", "COMSPEC", "WINDIR", "TERM"]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.HOME = isolatedDir;
  env.USERPROFILE = isolatedDir;
  env.APPDATA = path.join(isolatedDir, "appdata");
  env.LOCALAPPDATA = path.join(isolatedDir, "localappdata");
  env.XDG_CONFIG_HOME = path.join(isolatedDir, "config");
  env.TEMP = path.join(isolatedDir, "tmp");
  env.TMP = path.join(isolatedDir, "tmp");
  fs.mkdirSync(env.TEMP, { recursive: true });
  return env;
}

function assertNoSecretLeak(text, label) {
  if (/SESSDATA=\S+|bili_jct=\S+|DedeUserID=\S+/i.test(text)) {
    throw new Error(`${label} leaked credential-shaped output`);
  }
}

function runNodeCommand(entryPath, args, isolatedDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entryPath, ...args], {
      cwd: isolatedDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, COMMAND_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Timed out after ${COMMAND_TIMEOUT_MS}ms: ${path.basename(entryPath)} ${args.join(" ")}`));
        return;
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function runMcpStdioHandshake(entryPath, isolatedDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entryPath], {
      cwd: isolatedDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderr = "";
    const parsedResponses = new Map();
    const nonJsonLines = [];
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGKILL");
        }
        reject(err);
      } else {
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`MCP stdio handshake timed out after ${COMMAND_TIMEOUT_MS}ms for ${path.basename(entryPath)}`));
    }, COMMAND_TIMEOUT_MS);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.jsonrpc === "2.0" && msg.id !== undefined) {
            parsedResponses.set(msg.id, msg);
          } else if (!msg || msg.jsonrpc !== "2.0") {
            nonJsonLines.push(line);
          }
        } catch {
          nonJsonLines.push(line);
        }
      }

      if (parsedResponses.has(1) && !parsedResponses.has("__sent_list__")) {
        parsedResponses.set("__sent_list__", true);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      }

      if (parsedResponses.has(2)) {
        child.stdin.end();
      }
    });

    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      const trailing = stdoutBuf.trim();
      if (trailing) {
        try {
          const msg = JSON.parse(trailing);
          if (!msg || msg.jsonrpc !== "2.0") {
            nonJsonLines.push(trailing);
          }
        } catch {
          nonJsonLines.push(trailing);
        }
      }

      if (nonJsonLines.length > 0) {
        finish(new Error(`stdout polluted with non-JSON-RPC output (${nonJsonLines[0].slice(0, 120)})`));
        return;
      }

      const initResponse = parsedResponses.get(1);
      const listResponse = parsedResponses.get(2);
      if (!initResponse?.result?.serverInfo?.name) {
        finish(new Error(`Invalid initialize response from ${path.basename(entryPath)}: ${JSON.stringify(initResponse)}`));
        return;
      }
      if (!Array.isArray(listResponse?.result?.tools) || listResponse.result.tools.length !== EXPECTED_TOOLS) {
        finish(
          new Error(
            `Expected ${EXPECTED_TOOLS} tools from ${path.basename(entryPath)}, got ${listResponse?.result?.tools?.length ?? 0}`,
          ),
        );
        return;
      }
      if (code !== 0) {
        finish(new Error(`${path.basename(entryPath)} exited with code=${code} signal=${signal}; stderr=${stderr}`));
        return;
      }

      finish(null, {
        serverName: initResponse.result.serverInfo.name,
        serverVersion: initResponse.result.serverInfo.version ?? null,
        tools: listResponse.result.tools,
        stderr,
      });
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "bilibili-mcp-verify", version: "0.1.0" },
        },
      })}\n`,
    );
  });
}

function summarizeTools(tools) {
  const perTool = tools
    .map((tool) => {
      if (!tool.name || !tool.description) {
        throw new Error(`Tool missing name or description: ${JSON.stringify(tool).slice(0, 120)}`);
      }
      const { annotations } = tool;
      const openWorld = tool.name !== "get_credential_setup_instructions";
      if (
        annotations?.readOnlyHint !== true ||
        annotations.destructiveHint !== false ||
        annotations.openWorldHint !== openWorld
      ) {
        throw new Error(`Invalid annotations for ${tool.name}`);
      }
      return {
        name: tool.name,
        bytes: Buffer.byteLength(JSON.stringify(tool), "utf8"),
        hasAnnotations: Boolean(tool.annotations && Object.keys(tool.annotations).length > 0),
      };
    })
    .sort((a, b) => b.bytes - a.bytes);

  const totalBytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
  const approxTokens = Math.ceil(totalBytes / 4);
  const annotatedCount = perTool.filter((t) => t.hasAnnotations).length;

  return {
    toolCount: tools.length,
    totalBytes,
    approxTokens,
    annotatedCount,
    top5ByBytes: perTool.slice(0, 5),
  };
}

async function main() {
  const { maxToolsBytes, proofPath } = parseArgs(process.argv.slice(2));

  for (const requiredFile of [DIST_INDEX, DIST_CLI]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(`Build artifact missing: ${requiredFile}. Run 'npm run build' first.`);
    }
  }

  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "bilibili-mcp-verify-"));
  const env = buildIsolatedEnv(isolatedDir);

  try {
    const helpResult = await runNodeCommand(DIST_CLI, ["--help"], isolatedDir, env);
    if (helpResult.code !== 0 || !helpResult.stdout.includes("bilibili-mcp") || !helpResult.stdout.includes("doctor")) {
      throw new Error(`CLI --help check failed (code=${helpResult.code}): ${helpResult.stderr || helpResult.stdout}`);
    }
    assertNoSecretLeak(helpResult.stdout + helpResult.stderr, "CLI --help");

    const doctorResult = await runNodeCommand(DIST_CLI, ["doctor", "--json"], isolatedDir, env);
    if (doctorResult.code !== 1) {
      throw new Error(`Expected isolated doctor --json exit code 1 (needs_credentials), got ${doctorResult.code}`);
    }
    assertNoSecretLeak(doctorResult.stdout + doctorResult.stderr, "CLI doctor --json");
    const doctorPayload = JSON.parse(doctorResult.stdout.trim());
    if (
      doctorPayload.status !== "needs_credentials" ||
      doctorPayload.credentials?.configured !== false ||
      doctorPayload.credentials?.source !== "none" ||
      doctorPayload.asr?.status !== "not_installed"
    ) {
      throw new Error(`Unexpected isolated doctor payload: ${doctorResult.stdout.trim()}`);
    }

    const setupNonInteractive = await runNodeCommand(DIST_CLI, ["setup", "--non-interactive"], isolatedDir, env);
    if (setupNonInteractive.code === 0) {
      throw new Error("Expected isolated setup --non-interactive to fail without credentials");
    }
    assertNoSecretLeak(setupNonInteractive.stdout + setupNonInteractive.stderr, "CLI setup --non-interactive");

    const asrHelp = await runNodeCommand(DIST_CLI, ["setup", "--help"], isolatedDir, env);
    if (asrHelp.code !== 0 || !/^\s+--asr\s+/m.test(asrHelp.stdout)) {
      throw new Error("CLI setup --help did not advertise the standalone --asr option");
    }
    const asrNoTty = await runNodeCommand(DIST_CLI, ["setup", "--asr"], isolatedDir, env);
    if (asrNoTty.code !== 1 || !asrNoTty.stderr.includes("TTY")) {
      throw new Error("Expected interactive CLI setup --asr to require a TTY");
    }
    const asrMissingModel = await runNodeCommand(
      DIST_CLI, ["setup", "--asr", "--non-interactive"], isolatedDir, env,
    );
    if (asrMissingModel.code !== 1 || !asrMissingModel.stderr.includes("--asr-model <tiny|base|small>")) {
      throw new Error("Expected non-interactive CLI setup --asr to require --asr-model");
    }
    const asrPreflight = await runNodeCommand(
      DIST_CLI, ["setup", "--asr", "--non-interactive", "--asr-model", "tiny"], isolatedDir,
      { ...env, BILIBILI_ASR_PYTHON: path.join(isolatedDir, "missing-python.exe") },
    );
    if (
      asrPreflight.code !== 1 || !asrPreflight.stderr.includes("Python 3.9+") ||
      fs.existsSync(path.join(isolatedDir, ".bilibili-mcp"))
    ) {
      throw new Error("Expected CLI setup --asr to fail at Python preflight without creating the installation directory");
    }
    for (const check of [asrHelp, asrNoTty, asrMissingModel, asrPreflight]) {
      assertNoSecretLeak(check.stdout + check.stderr, "CLI setup --asr");
    }

    const indexHandshake = await runMcpStdioHandshake(DIST_INDEX, isolatedDir, env);
    assertNoSecretLeak(indexHandshake.stderr, "MCP dist/index.js stderr");

    const cliHandshake = await runMcpStdioHandshake(DIST_CLI, isolatedDir, env);
    assertNoSecretLeak(cliHandshake.stderr, "MCP dist/cli.js stderr");

    const toolAudit = summarizeTools(indexHandshake.tools);
    if (JSON.stringify(cliHandshake.tools) !== JSON.stringify(indexHandshake.tools)) {
      throw new Error(
        "Entrypoint tool catalogs differ",
      );
    }

    if (toolAudit.annotatedCount !== toolAudit.toolCount) {
      throw new Error("Every tool must declare annotations");
    }
    if (toolAudit.totalBytes > maxToolsBytes) {
      throw new Error(
        `tools/list serialized size ${toolAudit.totalBytes} bytes exceeds ceiling ${maxToolsBytes} bytes`,
      );
    }

    const proof = {
      verifiedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      isolatedChecks: {
        cliHelpExitCode: helpResult.code,
        cliDoctorStatus: doctorPayload.status,
        cliDoctorExitCode: doctorResult.code,
        cliSetupNonInteractiveExitCode: setupNonInteractive.code,
        cliSetupAsrNoTtyExitCode: asrNoTty.code,
        cliSetupAsrMissingModelExitCode: asrMissingModel.code,
        cliSetupAsrPreflightExitCode: asrPreflight.code,
        mcpIndexServer: `${indexHandshake.serverName}@${indexHandshake.serverVersion}`,
        mcpCliServer: `${cliHandshake.serverName}@${cliHandshake.serverVersion}`,
        stdoutJsonRpcPure: true,
      },
      toolsAudit: {
        ...toolAudit,
        ceilingBytes: maxToolsBytes,
      },
    };

    if (proofPath) {
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });
      fs.writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`, "utf8");
    }

    console.log(
      `runtime verify OK: ${toolAudit.toolCount} tools, ${toolAudit.totalBytes} bytes (~${toolAudit.approxTokens} tokens), annotated=${toolAudit.annotatedCount}/${toolAudit.toolCount}`,
    );
    console.log(
      `top tools by schema bytes: ${toolAudit.top5ByBytes.map((t) => `${t.name}=${t.bytes}`).join(", ")}`,
    );
  } finally {
    fs.rmSync(isolatedDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`runtime verify FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
