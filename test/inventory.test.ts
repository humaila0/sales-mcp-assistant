import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPlaceholderDatabaseUrl } from "./support/db-url";

/**
 * The golden values of db/migrations/0002_sample_data.sql, checked through
 * the real tools against the real database — a mock cannot catch a wrong
 * SQL statement. Every expected number is also written in that migration's
 * header comment, so one place states the truth and the other proves it.
 *
 * Prerequisite: `npm run db:migrate` has been run against the branch
 * DATABASE_URL points at. Without a configured database the whole suite
 * skips itself (see vitest.config.ts).
 */

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

const needsDatabase = isPlaceholderDatabaseUrl(env.DATABASE_URL);

/** Sends the client's HTTP requests straight to this Worker's fetch handler. */
function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!exports.default) throw new Error("Worker fetch handler is not exported");
  return exports.default.fetch(input, init);
}

function structured<T>(result: ToolResult): T {
  expect(result.isError).toBeUndefined();
  return result.structuredContent as T;
}

function textOf(result: ToolResult): string {
  const block = result.content.find((item) => item.type === "text");
  return block && block.type === "text" ? block.text : "";
}

describe.skipIf(needsDatabase)("the six tools against the sample data", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ name: "sales-mcp-db-client", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL("https://sales-mcp.test/mcp"), {
      fetch: workerFetch,
    });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
  });

  it("summarizes inventory exactly: 10 products, 588 units, stock value 2020.50", async () => {
    const result = await client.callTool({ name: "get_inventory_summary", arguments: {} });
    const summary = structured<{
      product_count: number;
      total_units_on_hand: number;
      stock_value: string;
      low_stock_count: number;
      out_of_stock_count: number;
    }>(result);

    expect(summary).toEqual({
      product_count: 10,
      total_units_on_hand: 588,
      stock_value: "2020.50",
      low_stock_count: 5,
      out_of_stock_count: 1,
    });
  });

  it("summarizes all sales exactly: 1756.25 from 12 orders, 514 units", async () => {
    const result = await client.callTool({ name: "get_sales_summary", arguments: {} });
    const summary = structured<{
      revenue: string;
      orders: number;
      units: number;
      average_order_value: string;
      top_products: Array<{ sku: string; product_name: string; revenue: string; units: number }>;
    }>(result);

    expect(summary.revenue).toBe("1756.25");
    expect(summary.orders).toBe(12);
    expect(summary.units).toBe(514);
    expect(summary.average_order_value).toBe("146.35");
    expect(summary.top_products[0]).toEqual({
      sku: "BEV-1001",
      product_name: "Mango Nectar 1L",
      revenue: "300.00",
      units: 120,
    });
  });

  it("narrows sales to October 2026: 371.25, 2 orders, 49 units", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2026-10-01", end_date: "2026-10-31" },
    });
    const summary = structured<{ revenue: string; orders: number; units: number }>(result);

    expect(summary.revenue).toBe("371.25");
    expect(summary.orders).toBe(2);
    expect(summary.units).toBe(49);
  });

  it("answers an empty date range with zeros instead of failing", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2027-01-01", end_date: "2027-01-31" },
    });
    const summary = structured<{ revenue: string; orders: number; units: number }>(result);

    expect(summary.revenue).toBe("0.00");
    expect(summary.orders).toBe(0);
    expect(summary.units).toBe(0);
    expect(textOf(result)).toContain("No sales in this range.");
  });

  it("finds a product by keyword", async () => {
    const result = await client.callTool({ name: "search_products", arguments: { query: "mango" } });
    const { products, count } = structured<{
      products: Array<{ sku: string; product_name: string; unit_price: string }>;
      count: number;
    }>(result);

    expect(count).toBe(1);
    expect(products[0].sku).toBe("BEV-1001");
    expect(products[0].unit_price).toBe("2.50");
  });

  it("returns product details by SKU", async () => {
    const result = await client.callTool({
      name: "get_product_details",
      arguments: { sku: "BEV-1002" },
    });
    const { product } = structured<{
      product: { product_name: string; quantity_on_hand: number; reorder_level: number };
    }>(result);

    expect(product.product_name).toBe("Cola 500ml (12-pack)");
    expect(product.quantity_on_hand).toBe(8);
    expect(product.reorder_level).toBe(20);
  });

  it("checks stock as enough or short, with the shortfall", async () => {
    const enough = structured<{ available: boolean; shortfall: number }>(
      await client.callTool({
        name: "check_stock",
        arguments: { sku: "BEV-1003", quantity: 100 },
      }),
    );
    expect(enough.available).toBe(true);
    expect(enough.shortfall).toBe(0);

    const short = structured<{ available: boolean; shortfall: number }>(
      await client.callTool({ name: "check_stock", arguments: { sku: "SNK-2002", quantity: 1 } }),
    );
    expect(short.available).toBe(false);
    expect(short.shortfall).toBe(1);
  });

  it("lists low stock by each product's own reorder level: 5 products", async () => {
    const result = await client.callTool({ name: "get_low_stock_products", arguments: {} });
    const { products, count, threshold } = structured<{
      products: Array<{ sku: string; quantity_on_hand: number }>;
      count: number;
      threshold: number | null;
    }>(result);

    expect(count).toBe(5);
    expect(threshold).toBeNull();
    // Lowest stock first: the out-of-stock peanuts lead the list.
    expect(products[0].sku).toBe("SNK-2002");
    expect(products.map((product) => product.sku)).toContain("BEV-1002");
  });

  it("honours an explicit threshold: 4 products at or below 10 units", async () => {
    const result = await client.callTool({
      name: "get_low_stock_products",
      arguments: { threshold: 10 },
    });
    const { products, count, threshold } = structured<{
      products: Array<{ sku: string; quantity_on_hand: number }>;
      count: number;
      threshold: number | null;
    }>(result);

    expect(count).toBe(4);
    expect(threshold).toBe(10);
    expect(products.map((product) => product.sku).sort()).toEqual([
      "BEV-1002",
      "HHD-3002",
      "PCR-4002",
      "SNK-2002",
    ]);
  });

  it("reports an unknown SKU as a clear tool error", async () => {
    const result = await client.callTool({
      name: "check_stock",
      arguments: { sku: "NOPE-9999", quantity: 1 },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No product with sku");
    expect(textOf(result)).toContain("search_products");
  });

  it("treats an SQL-injection payload as plain search text, never as SQL", async () => {
    // Each payload is the kind of input that would change the statement's shape
    // if it were ever concatenated into the SQL. Here it is only a LIKE pattern,
    // so it matches nothing — and the tables must still be there afterwards.
    for (const payload of ["'; DROP TABLE products; --", "' OR '1'='1"]) {
      const result = await client.callTool({
        name: "search_products",
        arguments: { query: payload },
      });
      const { count } = structured<{ count: number }>(result);

      expect(count, `payload: ${payload}`).toBe(0);
      expect(textOf(result), `payload: ${payload}`).toContain("No products match");
    }

    // Proof nothing was dropped: the next call reads the full catalog.
    const summary = structured<{ product_count: number }>(
      await client.callTool({ name: "get_inventory_summary", arguments: {} }),
    );
    expect(summary.product_count).toBe(10);
  });

  it("accepts a start_date with no end_date: everything from 2026-10-01 on", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2026-10-01" },
    });
    const summary = structured<{
      start_date: string | null;
      end_date: string | null;
      revenue: string;
      orders: number;
      units: number;
      average_order_value: string;
    }>(result);

    // Four orders: SO-1009 164.25, SO-1010 207.00, SO-1011 165.00, SO-1012 113.75.
    expect(summary.start_date).toBe("2026-10-01");
    expect(summary.end_date).toBeNull();
    expect(summary.revenue).toBe("650.00");
    expect(summary.orders).toBe(4);
    expect(summary.units).toBe(134);
    expect(summary.average_order_value).toBe("162.50");
  });

  it("accepts an end_date with no start_date: everything up to 2026-06-30", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { end_date: "2026-06-30" },
    });
    const summary = structured<{
      start_date: string | null;
      end_date: string | null;
      revenue: string;
      orders: number;
      units: number;
      average_order_value: string;
    }>(result);

    // Two orders: SO-1001 172.00 and SO-1002 65.00.
    expect(summary.start_date).toBeNull();
    expect(summary.end_date).toBe("2026-06-30");
    expect(summary.revenue).toBe("237.00");
    expect(summary.orders).toBe(2);
    expect(summary.units).toBe(110);
    expect(summary.average_order_value).toBe("118.50");
  });

  it("treats a range whose start_date equals its end_date as one day", async () => {
    const result = await client.callTool({
      name: "get_sales_summary",
      arguments: { start_date: "2026-10-07", end_date: "2026-10-07" },
    });
    const summary = structured<{ revenue: string; orders: number; units: number }>(result);

    // Only SO-1009 falls on 2026-10-07: 12 x 9.00 + 15 x 3.75 = 164.25.
    expect(summary.revenue).toBe("164.25");
    expect(summary.orders).toBe(1);
    expect(summary.units).toBe(27);
  });

  it("returns product details by product_id as well as by sku", async () => {
    const result = await client.callTool({
      name: "get_product_details",
      arguments: { product_id: "00000000-0000-4000-8000-000000000011" },
    });
    const { product } = structured<{
      product: {
        sku: string;
        product_name: string;
        quantity_on_hand: number;
        reorder_level: number;
      };
    }>(result);

    expect(product.sku).toBe("BEV-1001");
    expect(product.product_name).toBe("Mango Nectar 1L");
    expect(product.quantity_on_hand).toBe(120);
    expect(product.reorder_level).toBe(40);
  });

  it("narrows a keyword search to one category", async () => {
    // Every product name in the sample data contains the letter "a", so this
    // keyword alone matches all ten products — a baseline that shows exactly
    // what the category filter removes.
    const all = structured<{ count: number }>(
      await client.callTool({ name: "search_products", arguments: { query: "a" } }),
    );
    expect(all.count).toBe(10);

    const household = structured<{
      products: Array<{ sku: string; category: string }>;
      count: number;
    }>(
      await client.callTool({
        name: "search_products",
        arguments: { query: "a", category: "Household" },
      }),
    );

    expect(household.count).toBe(2);
    expect(household.products.map((product) => product.sku).sort()).toEqual([
      "HHD-3001",
      "HHD-3002",
    ]);
    for (const product of household.products) {
      expect(product.category).toBe("Household");
    }
  });
});
