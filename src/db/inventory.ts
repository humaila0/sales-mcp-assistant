/**
 * The inventory and sales query layer: fixed, reviewed SQL behind every tool.
 *
 * Three rules hold here, and the tools cannot work without them:
 *   1. The model never writes SQL. Every statement lives in this file, is
 *      reviewed like any other code, and is parameterized — a tool call can
 *      only fill in a value, never a table, filter or join of its own.
 *   2. Every query is scoped to ORG_ID as $1, taken from the constant below,
 *      never from tool input. There is no authentication on this demo server
 *      (see README), so the organization is fixed configuration instead.
 *   3. Money is formatted with to_char before it leaves Postgres, so results
 *      are stable strings ("1756.25"), and every ORDER BY on money sorts the
 *      NUMERIC expression, never the formatted alias.
 */
import { env } from "cloudflare:workers";
import { query, withClient } from "./neon";

/**
 * The single organization this demo serves. It is a constant, never tool
 * input: no call can read another company's rows, even if a model (or a
 * person) sends an org id of its own. The seed data is written under this id.
 */
export const ORG_ID = "demo-org";

/** How many rows any list may return. Bounded so one call cannot flood the model. */
const MAX_ROWS = 50;

/** One product as search results show it: money as a string, counts as numbers. */
export interface ProductSummary {
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  unit_price: string;
  quantity_on_hand: number;
}

/** One product with its stock rules, for details and stock checks. */
export interface ProductDetails extends ProductSummary {
  reorder_level: number;
}

/** One product at or below its stock limit, for the low-stock list. */
export interface LowStockProduct {
  sku: string;
  product_name: string;
  quantity_on_hand: number;
  reorder_level: number;
}

export interface InventorySummary {
  product_count: number;
  total_units_on_hand: number;
  stock_value: string;
  low_stock_count: number;
  out_of_stock_count: number;
}

export interface SalesTotals {
  orders: number;
  units: number;
  revenue: string;
  average_order_value: string;
}

export interface TopProduct {
  sku: string;
  product_name: string;
  revenue: string;
  units: number;
}

/**
 * Finds products whose name or SKU contains the search words (case-insensitive),
 * optionally narrowed to a category. `%value%` wildcards are part of the
 * parameter, so search text can never change the query's shape.
 */
export async function searchProducts(
  search: string,
  category: string | null,
  limit: number,
): Promise<ProductSummary[]> {
  const pattern = `%${search}%`;
  const categoryPattern = category === null ? null : `%${category}%`;

  return query<ProductSummary>(
    env,
    `SELECT p.product_id::text AS product_id,
            p.sku,
            p.product_name,
            c.category_name AS category,
            to_char(p.unit_price, 'FM999999990.00') AS unit_price,
            p.quantity_on_hand
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND (p.product_name ILIKE $2 OR p.sku ILIKE $2)
       AND ($3::text IS NULL OR c.category_name ILIKE $3)
     ORDER BY p.product_name
     LIMIT $4`,
    [ORG_ID, pattern, categoryPattern, limit],
  );
}

/** One fixed lookup: by SKU or by product id, whichever the caller has. */
const PRODUCT_LOOKUP = `
  SELECT p.product_id::text AS product_id,
         p.sku,
         p.product_name,
         c.category_name AS category,
         to_char(p.unit_price, 'FM999999990.00') AS unit_price,
         p.quantity_on_hand,
         p.reorder_level
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND (($2::text IS NOT NULL AND p.sku = $2)
      OR ($3::text IS NOT NULL AND p.product_id::text = $3))`;

/** Returns the one matching product, or null when nothing matches. */
export async function findProduct(
  sku: string | null,
  productId: string | null,
): Promise<ProductDetails | null> {
  const rows = await query<ProductDetails>(env, PRODUCT_LOOKUP, [ORG_ID, sku, productId]);
  return rows[0] ?? null;
}

/**
 * Products at or below their stock limit. With a threshold, every product is
 * compared to that one number; without one, each product is compared to its
 * own reorder_level. COALESCE keeps that choice inside the SQL.
 */
export async function getLowStockProducts(
  threshold: number | null,
): Promise<LowStockProduct[]> {
  return query<LowStockProduct>(
    env,
    `SELECT p.sku,
            p.product_name,
            p.quantity_on_hand,
            p.reorder_level
     FROM products AS p
     WHERE p.org_id = $1
       AND p.quantity_on_hand <= COALESCE($2::int, p.reorder_level)
     ORDER BY p.quantity_on_hand, p.sku
     LIMIT $3`,
    [ORG_ID, threshold, MAX_ROWS],
  );
}

/** One-row aggregate: catalog size, units, stock value, low and out of stock. */
export async function getInventorySummary(): Promise<InventorySummary> {
  const rows = await query<InventorySummary>(
    env,
    `SELECT COUNT(*)::int AS product_count,
            COALESCE(SUM(p.quantity_on_hand), 0)::int AS total_units_on_hand,
            to_char(COALESCE(SUM(p.quantity_on_hand * p.unit_price), 0), 'FM999999990.00') AS stock_value,
            COUNT(*) FILTER (WHERE p.quantity_on_hand <= p.reorder_level)::int AS low_stock_count,
            COUNT(*) FILTER (WHERE p.quantity_on_hand = 0)::int AS out_of_stock_count
     FROM products AS p
     WHERE p.org_id = $1`,
    [ORG_ID],
  );
  return rows[0];
}

/**
 * Sales totals and the top five products for an optional date range.
 *
 * Totals are computed per order in a subquery first (averaging row values
 * directly would weight orders with many lines too heavily), then summed.
 * An order with no items is excluded by the inner join, and an empty range
 * answers zeros rather than failing. Both queries run on one connection.
 */
export async function getSalesSummary(
  startDate: string | null,
  endDate: string | null,
): Promise<{ totals: SalesTotals; topProducts: TopProduct[] }> {
  return withClient(env, async (client) => {
    const totalsResult = await client.query<SalesTotals>(
      `SELECT COUNT(*)::int AS orders,
              COALESCE(SUM(per.units), 0)::int AS units,
              to_char(COALESCE(SUM(per.total), 0), 'FM999999990.00') AS revenue,
              to_char(COALESCE(AVG(per.total), 0), 'FM999999990.00') AS average_order_value
       FROM (
         SELECT o.order_id,
                SUM(i.quantity * i.unit_price) AS total,
                SUM(i.quantity) AS units
         FROM orders AS o
         JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1
           AND ($2::date IS NULL OR o.sale_date >= $2::date)
           AND ($3::date IS NULL OR o.sale_date <= $3::date)
         GROUP BY o.order_id
       ) AS per`,
      [ORG_ID, startDate, endDate],
    );

    const topResult = await client.query<TopProduct>(
      `SELECT p.sku,
              p.product_name,
              to_char(SUM(i.quantity * i.unit_price), 'FM999999990.00') AS revenue,
              SUM(i.quantity)::int AS units
       FROM order_items AS i
       JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = $1
         AND ($2::date IS NULL OR o.sale_date >= $2::date)
         AND ($3::date IS NULL OR o.sale_date <= $3::date)
       GROUP BY p.sku, p.product_name
       ORDER BY SUM(i.quantity * i.unit_price) DESC, p.product_name
       LIMIT 5`,
      [ORG_ID, startDate, endDate],
    );

    return { totals: totalsResult.rows[0], topProducts: topResult.rows };
  });
}
