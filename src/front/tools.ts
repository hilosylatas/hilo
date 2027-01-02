import {
  type CallToolResult,
  createMcpHandler,
  type ListToolsResult,
  McpServer,
} from "@modelcontextprotocol/server";
import { type Lata, LataError } from "./lata.ts";

/**
 * How many calls can wait for lata at once. A send can take 20 seconds, and lata
 * takes 21 requests in all. Of the others, 8 are for the user's phone, or agents could
 * keep the user from cancelling. See the limits in app.ts. The last one is for
 * alerting the user to a certificate.
 */
const MAX_CALLS = 12;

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
  let calls = 0;
  const ask = async (method: string, params?: object) => {
    if (calls >= MAX_CALLS) {
      throw new LataError(
        "Too many calls at once. This one did nothing. Try again soon.",
      );
    }
    // One whose client leaves still counts until lata answers.
    calls += 1;
    try {
      return await lata.request(method, params);
    } finally {
      calls -= 1;
    }
  };

  return createMcpHandler(
    () => {
      const mcp = new McpServer(
        { name: "hilo", version: "0.1.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      // The library checks these answers before it sends them.
      mcp.server.setRequestHandler(
        "tools/list",
        async () => (await ask("tools/list")) as ListToolsResult,
      );
      mcp.server.setRequestHandler(
        "tools/call",
        async ({ params: { name, arguments: args = {} } }) => {
          try {
            const call = { name, arguments: args };
            return (await ask("tools/call", call)) as CallToolResult;
          } catch (error) {
            if (!(error instanceof LataError)) throw error;
            // Some clients don't show agents any other kind of error, and this
            // one can say how to avoid sending a text twice.
            const content = [{ type: "text" as const, text: error.message }];
            return { isError: true, content };
          }
        },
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
