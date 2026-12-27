import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import toolsSource from "../src/tools.ts?raw";

const MCP_URL = new URL("https://sales-mcp.test/mcp");

/**
 * The six tools, as a client sees them. None of these tests needs a database:
 * they check the contract (names, read-only hints, validation and error
 * messages) that the model depends on, and they must pass on a fresh clone
 * with no .dev.vars at all.
 */

/** Sends the client's HTTP requests straight to this Worker's fetch handler. */
function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!exports.default) throw new Error("Worker fetch handler is not exported");
  return exports.default.fetch(input, init);
}

async function connectClient(): Promise<Client> {
  const client = new Client({ name: "sales-mcp-test-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch });
  await client.connect(transport);
  return client;
}

const EXPECTED_TOOLS = [
  "search_products",
  "get_product_details",
  "check_stock",
  "get_low_stock_products",
  "get_inventory_summary",
  "get_sales_summary",
] as const;

describe("the six tools", () => {
  let client: Client;

  afterAll(async () => {
    await client?.close();
  });

  it("are listed under exactly these names", async () => {
    client = await connectClient();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOLS]);
  });

  it("all carry read-only annotations", async () => {
    const { tools } = await client.listTools();

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
  });

  it("every tool has a description written for the model", async () => {
    const { tools } = await client.listTools();

    for (const tool of tools) {
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
    }
  });

  it("rejects an empty search query with a recoverable error", async () => {
    const result = await client.callTool({ name: "search_products", arguments: { query: "" } });

    expect(result.isError).toBe(true);
  });

  it("asks for a sku or product id instead of failing opaquely", async () => {
    const result = await client.callTool({ name: "get_product_details", arguments: {} });

    expect(result.isError).toBe(true);
    const text = result.content.find((item) => item.type === "text");
    expect(text && text.type === "text" ? text.text : "").toContain("sku or a product_id");
  });

  it("refuses a sales range whose start is after its end, before any query", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2026-12-31", end_date: "2026-01-01" },
    });

    expect(result.isError).toBe(true);
    const text = result.content.find((item) => item.type === "text");
    expect(text && text.type === "text" ? text.text : "").toContain("start_date");
  });

  it("rejects a start_date that is not an ISO date", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "next Tuesday" },
    });

    expect(result.isError).toBe(true);
  });

  it("offers no tenant, organization, company or user input of its own", async () => {
    const { tools } = await client.listTools();

    // The demo organization is a server-side constant (ORG_ID in
    // src/db/inventory.ts). If a schema ever grew one of these keys, a caller
    // could try to pick whose rows to read — the one rule this server must not
    // break — so the keys are asserted absent from every tool.
    const forbidden = new Set([
      "org",
      "org_id",
      "organization",
      "organization_id",
      "company",
      "company_id",
      "tenant",
      "tenant_id",
      "user",
      "user_id",
      "account",
      "account_id",
      "session",
      "token",
    ]);

    for (const tool of tools) {
      const schemas = [tool.inputSchema, tool.outputSchema];
      for (const schema of schemas) {
        const properties = (schema as { properties?: Record<string, unknown> }).properties ?? {};
        const offered = Object.keys(properties).filter((key) => forbidden.has(key));
        expect(offered, `${tool.name} offers a tenant-shaped input`).toEqual([]);
        expect(JSON.stringify(schema), `${tool.name} mentions the demo org`).not.toContain(
          "demo-org",
        );
      }
    }
  });

  it("rejects inputs that break a boundary, before any query runs", async () => {
    // Each of these is stopped by its Zod schema, so none of them should ever
    // reach the database. Together they pin the bounds that keep one call from
    // flooding the model's context or asking for something impossible.
    const cases: Array<{ label: string; name: string; arguments: Record<string, unknown> }> = [
      {
        label: "search_products limit above the cap of 50",
        name: "search_products",
        arguments: { query: "a", limit: 51 },
      },
      {
        label: "search_products query longer than 100 characters",
        name: "search_products",
        arguments: { query: "x".repeat(101) },
      },
      {
        label: "check_stock quantity below 1",
        name: "check_stock",
        arguments: { sku: "BEV-1001", quantity: 0 },
      },
      {
        label: "get_low_stock_products threshold below 0",
        name: "get_low_stock_products",
        arguments: { threshold: -1 },
      },
      {
        label: "get_sales_summary end_date that is not an ISO date",
        name: "get_sales_summary",
        arguments: { end_date: "not-a-date" },
      },
    ];

    for (const testCase of cases) {
      const result = await client.callTool({ name: testCase.name, arguments: testCase.arguments });
      expect(result.isError, testCase.label).toBe(true);
    }
  });

  it("accepts a range whose start_date equals its end_date", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2026-10-07", end_date: "2026-10-07" },
    });

    // The guard rejects only start_date > end_date, so an equal pair is a
    // legitimate single-day range and must never be called an inversion.
    // (With a database configured this call succeeds; without one it fails
    // later, for an unrelated reason. Either way the range was accepted.)
    const text = result.content.find((item) => item.type === "text");
    expect(text && text.type === "text" ? text.text : "").not.toContain("is after end_date");
  });

  it("answers an unknown tool name with a clean protocol error", async () => {
    await expect(client.callTool({ name: "delete_everything", arguments: {} })).rejects.toThrow();
  });

  it("strips credentials from every tool error path", () => {
    // The README promises that tool errors pass through safeMessage(). That
    // claim went stale once already, so it is checked against the source:
    // one safeMessage(err) per catch, and no raw err.message anywhere.
    const catches = toolsSource.match(/catch\s*\(\s*err\s*\)/g) ?? [];
    expect(catches.length).toBe(6);

    const guarded = toolsSource.match(/safeMessage\(err\)/g) ?? [];
    expect(guarded).toHaveLength(catches.length);
    expect(toolsSource).not.toContain("err.message");
    expect(toolsSource).not.toContain("instanceof Error");
  });
});
