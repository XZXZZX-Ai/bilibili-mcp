// MCP 服务器入口
import "./load-env.js";
import fs from "fs";
import { fileURLToPath } from "url";
import { server } from "./server.js";
import { redactSecrets } from "./utils/logger.js";
import { BoundedStdioServerTransport } from "./server/bounded-stdio-transport.js";

// Reusable default server export for programmatic use
export default server;

// 启动服务器的入口点
async function main() {
  const transport = new BoundedStdioServerTransport();
  await server.connect(transport);
  console.error("Bilibili MCP server running on stdio");
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

// 检查是否作为主模块运行
if (isMainModule()) {
  main().catch((error) => {
    console.error("Fatal error:", redactSecrets(error));
    process.exit(1);
  });
}
