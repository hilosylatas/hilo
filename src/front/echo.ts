import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** Proves the whole path before any message data is involved. */
export function createEcho({
  log,
  maxBytes,
}: {
  log: (message: string) => void;
  maxBytes: number;
}) {
  return createMcpHandler(
    () => {
      const server = new McpServer({ name: "hilo", version: "0.1.0" });
      server.registerTool(
        "echo",
        {
          title: "Echo",
          description: "Returns the text it was given. Tests the connection.",
          inputSchema: z.object({ text: z.string().max(10_000) }),
          annotations: {
            readOnlyHint: true,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        ({ text }) => ({ content: [{ type: "text", text }] }),
      );
      return server;
    },
    {
      maxRequestBodySize: maxBytes,
      maxSubscriptions: 5,
      // Errors and the library's own messages could repeat what was sent.
      onerror: (error) => log(`MCP request failed: ${error.name}`),
      logger: {},
    },
  );
}
