import { disposeAsrSession, disposeAsrSessionSync } from "../asr/transcription.js";
import { server } from "../server.js";
import { BoundedStdioServerTransport } from "./bounded-stdio-transport.js";

export async function startMcpStdioServer(): Promise<void> {
  const transport = new BoundedStdioServerTransport();
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;

  const cleanup = (exitCode?: number): Promise<void> => {
    if (!shuttingDown) {
      shuttingDown = true;
      process.stdin.off("end", onStdinEnd);
      process.stdin.off("close", onStdinClose);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      shutdownPromise = (async () => {
        try {
          await transport.close().catch(() => undefined);
        } finally {
          await disposeAsrSession();
        }
      })();
    }
    const active = shutdownPromise ?? Promise.resolve();
    if (exitCode !== undefined) {
      void active.finally(() => {
        disposeAsrSessionSync();
        process.exit(exitCode);
      });
    }
    return active;
  };

  const onStdinEnd = () => {
    void cleanup();
  };
  const onStdinClose = () => {
    void cleanup();
  };
  const onSigInt = () => {
    void cleanup(130);
  };
  const onSigTerm = () => {
    void cleanup(143);
  };

  transport.onclose = () => {
    void cleanup();
  };

  process.stdin.once("end", onStdinEnd);
  process.stdin.once("close", onStdinClose);
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  try {
    await server.connect(transport);
  } catch (error) {
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinClose);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await disposeAsrSession().catch(() => undefined);
    throw error;
  }
  console.error("Bilibili MCP server running on stdio");
}
