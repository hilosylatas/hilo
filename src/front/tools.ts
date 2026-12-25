import {
  type CallToolResult,
  createMcpHandler,
  type ListToolsResult,
  McpServer,
} from "@modelcontextprotocol/server";
import type { Lata } from "./lata.ts";

/** Offers whatever tools lata does. lata decides what each one may read. */
export function createTools({
  lata,
  log,
  maxBytes,
}: {
  lata: Lata;
  log: (message: string) => void;
  maxBytes: number;
}) {
  return createMcpHandler(
    () => {
      const mcp = new McpServer(
        { name: "hilo", version: "0.1.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      // The library checks these answers before it sends them.
      mcp.server.setRequestHandler(
        "tools/list",
        async () => (await lata.request("tools/list")) as ListToolsResult,
      );
      mcp.server.setRequestHandler(
        "tools/call",
        async ({ params: { name, arguments: args = {} } }) =>
          (await lata.request("tools/call", {
            name,
            arguments: args,
          })) as CallToolResult,
      );
      return mcp;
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
