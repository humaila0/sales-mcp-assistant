import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerTools } from "./tools";

const SERVER_INFO = {
  name: "sales-mcp-assistant",
  version: "0.1.0",
} as const;

/**
 * The handler is created once, when the Worker starts. The factory inside it
 * runs once per HTTP request and builds a fresh McpServer, so no request can
 * see another request's state. Served at /mcp by default.
 *
 * All six tools are read-only inventory and sales queries; the demo
 * organization they scope to is a constant in src/db/inventory.ts, never
 * something a caller sends.
 */
const handler = createMcpHandler(() => {
  const server = new McpServer(SERVER_INFO);
  registerTools(server);
  return server;
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
