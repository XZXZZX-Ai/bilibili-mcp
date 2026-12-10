// MCP 服务器定义
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "fs";
import { logger } from "./utils/logger.js";
import { createAsrProgressObserver } from "./server/asr-progress.js";
import { toolSchemas } from "./server/tool-schemas.js";
import { handleToolCall } from "./server/tool-handlers.js";
import {
  buildGenericErrorPayload,
  toErrorTextContent,
} from "./server/error-response.js";
import { runWithOperationSignal } from "./security/operation-context.js";

const packageJson = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
);

// 创建 MCP 服务器实例
export const server = new Server(
  {
    name: "bilibili-mcp-server",
    version: packageJson.version,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// 注册工具列表处理器
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: toolSchemas,
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args, _meta } = request.params;
  const token = _meta?.progressToken;
  const onProgress = name === "get_video_transcript" &&
    (typeof token === "string" || (typeof token === "number" && Number.isFinite(token)))
    ? createAsrProgressObserver(token, extra.sendNotification, extra.signal)
    : undefined;

  try {
    return await runWithOperationSignal(
      extra?.signal,
      async () => await handleToolCall(
        name,
        args,
        extra?.signal,
        onProgress,
      ),
    );
  } catch (error) {
    logger.error(
      "Error processing MCP tool",
      { error },
      { type: "mcp-tool-error" },
    );
    return toErrorTextContent(buildGenericErrorPayload(error));
  }
});
