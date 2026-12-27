import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeMessage } from "./db/neon";
import {
  findProduct,
  getInventorySummary,
  getLowStockProducts,
  getSalesSummary,
  searchProducts,
} from "./db/inventory";

/**
 * Tool definitions are prompts. The model never reads this file, it only sees
 * the name, title, description, schemas and annotations below, so every string
 * here is written for the model to choose and fill in the right tool.
 *
 * All six tools are read-only inventory and sales queries. Each one catches
 * its own database errors and answers with a recoverable tool error whose
 * message has already been stripped of credentials (src/db/neon.ts).
 */

/** Hints shared by the six read-only tools. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const productSummarySchema = z.object({
  product_id: z.string(),
  sku: z.string(),
  product_name: z.string(),
  category: z.string(),
  unit_price: z.string().describe('Catalog price as a money string, e.g. "2.50".'),
  quantity_on_hand: z.number().int(),
});

const productDetailsSchema = productSummarySchema.extend({
  reorder_level: z.number().int().describe("Stock at or below this counts as low stock."),
});

const lowStockProductSchema = z.object({
  sku: z.string(),
  product_name: z.string(),
  quantity_on_hand: z.number().int(),
  reorder_level: z.number().int(),
});

/** Turns "no rows" into a next step the model can take, instead of silence. */
function noProductsMessage(search: string, category: string | null): string {
  const scope = category === null ? "" : ` in category "${category}"`;
  return (
    `No products match "${search}"${scope}. ` +
    `Try fewer or different words, or call get_inventory_summary to see what exists.`
  );
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "search_products",
    {
      title: "Search products",
      description:
        "Searches the product catalog by keyword. Use it when the user asks about a product by name or SKU, to find a product's id or SKU, or to list products in a category. Returns matching products with their SKU, category, price and quantity on hand; it does not explain stock status (use check_stock for that).",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(1, "query must not be empty")
          .max(100, "query must be 100 characters or fewer")
          .describe(
            "Words to look for in product names and SKUs, for example \"mango\", \"shampoo\" or \"BEV\". Matched case-insensitively, so part of a word is enough.",
          ),
        category: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe('Only products in this category, for example "Beverages". Optional.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many products to return, alphabetical by name. Defaults to 20."),
      }),
      outputSchema: z.object({
        products: z.array(productSummarySchema),
        count: z.number().int(),
      }),
      annotations: { title: "Search products", ...READ_ONLY },
    },
    async ({ query, category, limit }) => {
      try {
        const products = await searchProducts(query, category ?? null, limit);

        const text =
          products.length === 0
            ? noProductsMessage(query, category ?? null)
            : [
                `${products.length} product(s) matching "${query}":`,
                ...products.map(
                  (product) =>
                    `- ${product.product_name} (sku ${product.sku}, ${product.category}, ` +
                    `price ${product.unit_price}, on hand ${product.quantity_on_hand})`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: { products, count: products.length },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not search products: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "get_product_details",
    {
      title: "Get product details",
      description:
        "Returns one product's full record — name, SKU, category, price, quantity on hand and reorder level — looked up by SKU or by product id. Use it when you already have a SKU or product id from search_products, or when the user names one product exactly. If you only have a name or a vague description, call search_products first.",
      inputSchema: z.object({
        sku: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .optional()
          .describe('The product\'s SKU, e.g. "BEV-1001". Provide sku or product_id.'),
        product_id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("The product id exactly as returned by search_products. Provide sku or product_id."),
      }),
      outputSchema: z.object({ product: productDetailsSchema }),
      annotations: { title: "Get product details", ...READ_ONLY },
    },
    async ({ sku, product_id }) => {
      if (!sku && !product_id) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Provide a sku or a product_id. If you only have a product name, call search_products first to get one.",
            },
          ],
        };
      }

      try {
        const product = await findProduct(sku ?? null, product_id ?? null);

        if (!product) {
          const identifier = sku ?? product_id;
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `No product with ${sku ? `sku "${sku}"` : `product_id "${product_id}"`}. Nothing was read. Use search_products to find the right identifier (you searched for: ${identifier}).`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text:
                `${product.product_name} (sku ${product.sku}, ${product.category}): ` +
                `price ${product.unit_price}, ${product.quantity_on_hand} on hand, ` +
                `reorder level ${product.reorder_level}.`,
            },
          ],
          structuredContent: { product },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not read the product: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "check_stock",
    {
      title: "Check stock",
      description:
        "Checks whether enough stock is on hand for a requested quantity of one product, identified by SKU. Use it for questions like \"do we have 10 of BEV-1002?\" or \"is X in stock?\". It answers with the quantity on hand and, when short, by how much.",
      inputSchema: z.object({
        sku: z
          .string()
          .trim()
          .min(1, "sku must not be empty")
          .max(40, "sku must be 40 characters or fewer")
          .describe('The product\'s SKU, e.g. "BEV-1001". Use search_products first if you do not know it.'),
        quantity: z
          .number()
          .int()
          .min(1, "quantity must be at least 1")
          .max(1_000_000, "quantity must be 1000000 or fewer")
          .describe("How many units the user wants. A positive whole number."),
      }),
      outputSchema: z.object({
        sku: z.string(),
        product_name: z.string(),
        quantity_on_hand: z.number().int(),
        requested: z.number().int(),
        available: z.boolean().describe("True when quantity_on_hand covers the request."),
        shortfall: z.number().int().describe("Units short; 0 when available."),
      }),
      annotations: { title: "Check stock", ...READ_ONLY },
    },
    async ({ sku, quantity }) => {
      try {
        const product = await findProduct(sku, null);

        if (!product) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `No product with sku "${sku}". Nothing was checked. Use search_products to find the right SKU.`,
              },
            ],
          };
        }

        const available = product.quantity_on_hand >= quantity;
        const shortfall = available ? 0 : quantity - product.quantity_on_hand;

        const text = available
          ? `${product.product_name} (sku ${product.sku}): ${product.quantity_on_hand} on hand, ` +
            `${quantity} requested — enough stock.`
          : `${product.product_name} (sku ${product.sku}): ${product.quantity_on_hand} on hand, ` +
            `${quantity} requested — short by ${shortfall}.`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            sku: product.sku,
            product_name: product.product_name,
            quantity_on_hand: product.quantity_on_hand,
            requested: quantity,
            available,
            shortfall,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not check stock: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "get_low_stock_products",
    {
      title: "Get low stock products",
      description:
        "Lists products that are running out, lowest stock first. Without a threshold it uses each product's own reorder level (the level at which the business reorders); with a threshold it lists everything at or below that number of units. Use it for \"what needs reordering?\" or \"which products are below 10?\".",
      inputSchema: z.object({
        threshold: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe(
            "Optional: only products with this many units or fewer on hand. Omit it to use each product's own reorder level.",
          ),
      }),
      outputSchema: z.object({
        products: z.array(lowStockProductSchema),
        count: z.number().int(),
        threshold: z
          .number()
          .int()
          .nullable()
          .describe("The threshold that was used, or null when each product's reorder level was used."),
      }),
      annotations: { title: "Get low stock products", ...READ_ONLY },
    },
    async ({ threshold }) => {
      try {
        const products = await getLowStockProducts(threshold ?? null);

        const basis =
          threshold === undefined
            ? "each product's own reorder level"
            : `a threshold of ${threshold} unit(s)`;

        const text =
          products.length === 0
            ? `No products are at or below ${basis}.`
            : [
                `${products.length} product(s) at or below ${basis}, lowest stock first:`,
                ...products.map(
                  (product) =>
                    `- ${product.product_name} (sku ${product.sku}): ` +
                    `${product.quantity_on_hand} on hand, reorder level ${product.reorder_level}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: { products, count: products.length, threshold: threshold ?? null },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not list low stock products: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "get_inventory_summary",
    {
      title: "Get inventory summary",
      description:
        "Summarizes the whole catalog: how many products there are, units on hand, the total value of stock at catalog prices, how many products are at or below their reorder level, and how many are out of stock. Use it for \"how are we doing on stock overall?\" before drilling into individual products.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        product_count: z.number().int(),
        total_units_on_hand: z.number().int(),
        stock_value: z.string().describe('Total value of stock as a money string, e.g. "2020.50".'),
        low_stock_count: z.number().int(),
        out_of_stock_count: z.number().int(),
      }),
      annotations: { title: "Get inventory summary", ...READ_ONLY },
    },
    async () => {
      try {
        const summary = await getInventorySummary();

        const text =
          `${summary.product_count} product(s), ${summary.total_units_on_hand} unit(s) on hand, ` +
          `stock value ${summary.stock_value}. ` +
          `${summary.low_stock_count} product(s) at or below reorder level, ` +
          `${summary.out_of_stock_count} out of stock. ` +
          `Use get_low_stock_products for the list.`;

        return {
          content: [{ type: "text", text }],
          structuredContent: summary,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not summarize inventory: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Summarizes sales for an optional date range: revenue, number of orders, units sold, average order value, and the five best-selling products by revenue. Use it for questions like \"how did sales do in October?\", \"total revenue this year\" or \"what sold best?\". With no dates it covers all sales.",
      inputSchema: z.object({
        start_date: z
          .string()
          .regex(ISO_DATE, "start_date must be YYYY-MM-DD")
          .optional()
          .describe('First day of the range, inclusive, as YYYY-MM-DD, e.g. "2026-10-01". Optional.'),
        end_date: z
          .string()
          .regex(ISO_DATE, "end_date must be YYYY-MM-DD")
          .optional()
          .describe('Last day of the range, inclusive, as YYYY-MM-DD, e.g. "2026-10-31". Optional.'),
      }),
      outputSchema: z.object({
        start_date: z.string().nullable(),
        end_date: z.string().nullable(),
        revenue: z.string().describe('Total revenue as a money string, e.g. "1756.25".'),
        orders: z.number().int(),
        units: z.number().int(),
        average_order_value: z.string(),
        top_products: z.array(
          z.object({
            sku: z.string(),
            product_name: z.string(),
            revenue: z.string(),
            units: z.number().int(),
          }),
        ),
      }),
      annotations: { title: "Get sales summary", ...READ_ONLY },
    },
    async ({ start_date, end_date }) => {
      // Checked before any query runs, so a bad range never reaches the database.
      if (start_date && end_date && start_date > end_date) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `start_date ${start_date} is after end_date ${end_date}. Swap them or widen the range, then call get_sales_summary again.`,
            },
          ],
        };
      }

      try {
        const { totals, topProducts } = await getSalesSummary(start_date ?? null, end_date ?? null);

        const range =
          start_date || end_date
            ? `${start_date ?? "the beginning"} to ${end_date ?? "today"}`
            : "all time";

        const text = [
          `Sales, ${range}: revenue ${totals.revenue} from ${totals.orders} order(s), ` +
            `${totals.units} unit(s), average order value ${totals.average_order_value}.`,
          topProducts.length === 0
            ? "No sales in this range."
            : "Top products by revenue:",
          ...topProducts.map(
            (product) =>
              `- ${product.product_name} (sku ${product.sku}): ` +
              `revenue ${product.revenue}, ${product.units} unit(s)`,
          ),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            start_date: start_date ?? null,
            end_date: end_date ?? null,
            ...totals,
            top_products: topProducts,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not summarize sales: ${safeMessage(err)}`,
            },
          ],
        };
      }
    },
  );
}
