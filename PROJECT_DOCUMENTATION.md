# Sales MCP Assistant — Project Documentation

Companion to [README.md](README.md). The README is the short overview; this file records the design, the schema, what each tool does, how it is secured, how it is tested, and how it was built.

| | |
|---|---|
| **Public MCP endpoint** | `https://sales-mcp-assistant.humailafarooq77.workers.dev/mcp` |
| **Transport** | Streamable HTTP |
| **Hosting** | Cloudflare Workers |
| **Worker name / version** | `sales-mcp-assistant` `0.1.0` |
| **Database** | Neon PostgreSQL |
| **Scope** | Read-only demo on sample data, no authentication |

---

## 1. Architecture

### 1.1 Data flow

```
   ChatGPT / Claude
   (custom connector)
           │
           │  Streamable HTTP  →  POST /mcp
           ▼
   ┌───────────────────────────────┐
   │  Cloudflare Worker            │
   │  sales-mcp-assistant          │
   │    src/index.ts   server +    │
   │                   /mcp       │
   │    src/tools.ts   Zod        │
   │                   schemas,   │
   │                   SQL,       │
   │                   errors     │
   │    src/db/        connection  │
   │                   + queries  │
   └───────────────┬───────────────┘
                   │  one Postgres connection per call
                   ▼
   ┌───────────────────────────────┐
   │  Neon PostgreSQL              │
   │  categories, products,        │
   │  orders, order_items          │
   └───────────────────────────────┘
```

### 1.2 Request lifecycle

1. A client sends a JSON-RPC `initialize`, then `tools/list` or `tools/call`, to `POST /mcp`.
2. The MCP server (`src/index.ts`) registers the six tools and hands the call to `src/tools.ts`.
3. The tool's Zod schema validates the arguments. An invalid argument is rejected here — no query runs.
4. `src/db/inventory.ts` builds a parameterised statement with the fixed tenant id as `$1`.
5. `src/db/neon.ts` opens a connection, runs the statement with a 10-second connect and statement timeout, and closes the connection before returning.
6. The tool returns a short text summary plus `structuredContent` matching its output schema.
7. On failure, the handler catches the error and passes it through `safeMessage()` so no credential can reach the client.

### 1.3 Process boundaries

| Concern | Where it lives |
|---|---|
| Protocol and transport | `@modelcontextprotocol/server`, Streamable HTTP at `/mcp` |
| Tool definitions and validation | `src/tools.ts` |
| SQL text and row mapping | `src/db/inventory.ts` |
| Connection lifecycle and error sanitising | `src/db/neon.ts` |
| Worker configuration and the secret declaration | `cloudflare.config.ts` |
| Migrations and seed data | `db/migrations/` |
| Database scripts | `scripts/` |

No state is kept in Worker memory between requests. Every call is independent.

---

## 2. Database schema

Four tables in third normal form: each fact is stored once, in the table it describes. Every table carries `org_id`, and every primary key and foreign key includes it, so a child row can only ever match a parent in the same organisation.

### `categories`

| Column | Type | Notes |
|---|---|---|
| `org_id` | `TEXT` | part of the primary key |
| `category_id` | `UUID` | default `gen_random_uuid()` |
| `category_name` | `TEXT` | unique per organisation |

### `products`

| Column | Type | Notes |
|---|---|---|
| `org_id` | `TEXT` | part of the primary key |
| `product_id` | `UUID` | default `gen_random_uuid()` |
| `sku` | `TEXT` | unique per organisation |
| `product_name` | `TEXT` | |
| `category_id` | `UUID` | foreign key to `categories` — named by key, not repeated as text (3NF) |
| `unit_price` | `NUMERIC(10,2)` | catalog price, `>= 0` |
| `reorder_level` | `INTEGER` | at or below this, the product counts as low stock |
| `quantity_on_hand` | `INTEGER` | `>= 0`; a current snapshot, not reduced by the sales history |

### `orders`

| Column | Type | Notes |
|---|---|---|
| `org_id` | `TEXT` | part of the primary key |
| `order_id` | `UUID` | default `gen_random_uuid()` |
| `order_no` | `TEXT` | unique per organisation |
| `sale_date` | `DATE` | filtered by `get_sales_summary` |

### `order_items`

| Column | Type | Notes |
|---|---|---|
| `org_id` | `TEXT` | part of the primary key |
| `order_id` | `UUID` | foreign key to `orders` |
| `product_id` | `UUID` | foreign key to `products` |
| `quantity` | `INTEGER` | `> 0` |
| `unit_price` | `NUMERIC(10,2)` | price charged at sale time — a deliberate copy of the catalog price, so later catalog changes cannot rewrite sales history |

Primary key: `(org_id, order_id, product_id)`.

**Index:** `orders_org_sale_date_idx` on `(org_id, sale_date)` — the sales summary filters and sorts orders by date for one organisation.

**Tenant:** the demo serves exactly one organisation, `demo-org`, held as the constant `ORG_ID` in `src/db/inventory.ts`. It is passed as `$1` in every query; no caller can supply it.

### Sample data totals (from `0002_sample_data.sql`)

| Measure | Value |
|---|---|
| Products | 10 |
| Units on hand | 588 |
| Stock value | `2020.50` |
| Low stock / out of stock | 5 / 1 |
| Orders | 12 |
| Revenue | `1756.25` from 514 units |
| Average order value | `146.35` |
| October 2026 | `371.25`, 2 orders, 49 units |
| Best seller | Mango Nectar 1L (`300.00`) |

---

## 3. Tool descriptions

All six tools share the annotations `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. None accepts an organisation, tenant, company or user id.

### `search_products`

Finds products by keyword or SKU, optionally filtered by category and capped by `limit` (1–50, default 20).
**Input:** `query` (required, 1–100 chars), `category` (optional), `limit`.
**Output:** `products[]` with `product_id`, `sku`, `product_name`, `category`, `unit_price`, `quantity_on_hand`, plus `count`.
**Example:** `query: "mango"` → Mango Nectar 1L, `BEV-1001`, Beverages, `2.50`, 120 on hand.

### `get_product_details`

Full details for one product, looked up by SKU or product id.
**Input:** `sku` or `product_id`.
**Output:** the product row including `reorder_level`.
**Example:** `sku: "BEV-1002"` → Cola 500ml (12-pack), `9.00`, 8 on hand, reorder level 20.

### `check_stock`

Answers whether enough stock exists for a requested quantity.
**Input:** `sku` (required), `quantity` (integer ≥ 1).
**Output:** `quantity_on_hand`, `requested`, `available`, `shortfall`.
**Example:** `BEV-1003`, quantity `100` → 240 on hand, `available: true`, `shortfall: 0`.

### `get_low_stock_products`

Lists products at or below their own reorder level, lowest stock first.
**Input:** `threshold` (optional override, ≥ 0).
**Output:** the matching products with `quantity_on_hand` and `reorder_level`, plus `count` and `threshold`.
**Result on the sample data:** 5 products, led by Salted Peanuts 200g (`SNK-2002`) at 0 on hand.

### `get_inventory_summary`

Aggregate stock position.
**Input:** none.
**Output:** `product_count`, `total_units_on_hand`, `stock_value`, `low_stock_count`, `out_of_stock_count`.
**Result on the sample data:** 10 products, 588 units, `2020.50`, 5 low, 1 out of stock.

### `get_sales_summary`

Aggregate sales for a date range.
**Input:** `start_date`, `end_date` (ISO `YYYY-MM-DD`, either or both optional; a range whose start equals its end is a single day).
**Output:** `revenue`, `orders`, `units`, `average_order_value`, and best-seller information.
**Result on the sample data:** October 2026 → `371.25`, 2 orders, 49 units. `2026-10-07` alone → `164.25`, 1 order, 27 units.

---

## 4. Implementation

### 4.1 Language and build

TypeScript in strict mode, ES modules, `async`/`await` throughout. The Cloudflare CLI (`cf`) builds the code through Cloudflare's Vite plugin; TypeScript is used for type-checking only (`noEmit`), so `npm run typecheck` runs `cf workers types && tsc`.

### 4.2 Validation

Every tool input and output is wrapped in a Zod 4 `z.object(...)`. The schema gives the TypeScript type, the runtime check and the JSON Schema in one place, so a client sees the same constraints the server enforces. Boundaries are tight: string lengths, integer ranges and ISO date patterns are all checked before any query runs.

### 4.3 Database access

- **One connection per call.** The Workers runtime ties a TCP socket to the request that created it; sockets cannot be created in global scope and shared across requests. A connection is therefore opened inside the tool call and closed before the call returns, so no socket and no row outlives its request.
- **Parameterised statements only.** Values are bound as `$1`, `$2`, … — never interpolated into SQL text. The tenant id is always `$1`.
- **Timeouts.** `connectionTimeoutMillis: 10_000` and `statement_timeout: 10_000`, so a dead endpoint or a runaway query fails the call instead of hanging it.

### 4.4 Errors

All six tool handlers wrap their work in `catch (err)` and return `safeMessage(err)` in the message. `safeMessage` strips anything that looks like a credential, so a connection failure reports that the database could not be reached without ever echoing the connection string. A static test asserts there are exactly six `catch (err)` blocks, six `safeMessage(err)` calls, and no raw `err.message` anywhere in `src/tools.ts`.

### 4.5 Configuration and secrets

`cloudflare.config.ts` declares `DATABASE_URL` as `bindings.secret()` — a declaration only, never a value. Locally `cf dev` fills it from the git-ignored `.dev.vars`; for a deploy it comes from a git-ignored `.deploy.secrets` file passed with `--secrets-file`. Neither file is committed, and no value appears in this documentation.

---

## 5. Security

| Control | How it works |
|---|---|
| **Read-only** | All six tools are `readOnlyHint: true` / `destructiveHint: false`. `test/readonly.test.ts` statically guards the SQL source: no `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `GRANT`, `REVOKE` or `FOR UPDATE`, and every `SELECT` is scoped to `org_id`. |
| **Parameterised SQL** | No value is ever interpolated into a query string. An SQL-injection payload is returned as plain search text with the tables intact — asserted by a test. |
| **Fixed tenant scope** | Every query is scoped to the server-side constant `demo-org` as `$1`. `test/tools.test.ts` asserts that no tool input schema offers `org`, `org_id`, `organization`, `company`, `tenant`, `user`, `account`, `session` or `token`. |
| **Credential-safe errors** | Every handler passes errors through `safeMessage()`; a static test keeps that claim true. |
| **Public endpoint, no authentication** | The `/mcp` URL is open to anyone who has it. This is a deliberate, approved choice for a read-only demo on sample data. **It must not be placed in front of real data or real customers.** |
| **Sample data only** | Every product, order and price is fictional seed data. There is nothing confidential to leak. |
| **No rate limiting or quota** | The endpoint can be called in a loop. The 10-second statement and connection timeouts bound the cost of any single call. |

**Known limitations:** no authentication, no rate limiting, single fixed tenant, sample data only.

---

## 6. Testing

### 6.1 Commands

```powershell
npm run typecheck      # cf workers types && tsc
npm test               # vitest run
npm run db:ping        # verify database connectivity
npm run db:migrate     # create tables and seed sample data (safe to re-run)
```

Tests run inside the Workers runtime through Cloudflare's Vitest plugin, with the Worker loaded from `cloudflare.config.ts` and no network access to Cloudflare.

### 6.2 Test suites

| Suite | What it proves | Needs a database? |
|---|---|---|
| `test/neon.test.ts` | Connection failure modes are reported clearly and without leaking credentials | No |
| `test/tools.test.ts` | The six tool names, read-only annotations, Zod boundary validation, acceptance of an equal `start_date`/`end_date`, a clean error for an unknown tool name, absence of any tenant input, and a static `safeMessage` guard | No |
| `test/readonly.test.ts` | Static guard over the SQL source: no writes, every `SELECT` org-scoped | No |
| `test/dev-vars.test.ts` | The secrets-file reader returns a single entry, throws on a duplicate naming both line numbers but never the values, treats a missing file as unset, and does not swallow an unreadable file. Every test points at a throwaway file | No |
| `test/inventory.test.ts` | Golden values from the sample data through the real tools and the real database; SQL-injection payload handled as text; half-open and single-day date ranges. Skips itself if `DATABASE_URL` is not configured | Yes |

### 6.3 Verification results

| Check | Result |
|---|---|
| TypeScript typecheck | **Passed** |
| Automated tests | **38 / 38 passed across 5 test files** |
| Database connectivity | **Passed** (`npm run db:ping`) |
| All 6 MCP tools | **Tested successfully against the deployed Worker** |

### 6.4 Live endpoint checks

Against `https://sales-mcp-assistant.humailafarooq77.workers.dev/mcp`:

- **Initialization** — `initialize` returned HTTP 200 with `Content-Type: text/event-stream`, `protocolVersion: 2025-06-18`, `capabilities: { tools: { listChanged: true } }` and `serverInfo: { name: "sales-mcp-assistant", version: "0.1.0" }`.
- **`tools/list`** — all six tools, each `readOnlyHint: true` / `destructiveHint: false`, with no tenant, organisation, company or user property in any input schema.
- **Tool calls** — all six succeeded and matched the golden values in §2.

### 6.5 Integration testing (separate from the automated tests)

The **deployed** MCP server was connected and tested with both the **ChatGPT (GPT) custom connector** and the **Claude custom connector**. Both integrations successfully executed **inventory summary**, **product search**, and **low-stock product** queries.

These were manual end-to-end checks of the live server. They are separate from, and did not run, the 38 automated tests in §6.3.

---

## 7. Technical decisions

| Decision | Why |
|---|---|
| **Read-only, single tenant** | The demo serves exactly one organisation from a server-side constant, so the tenant can never be supplied by a caller and there is no second organisation to leak. |
| **Connection per call** | The Workers runtime ties a TCP socket to the request that opened it, so pooling in module scope would fail at runtime. |
| **Validation before the database** | Every input passes a Zod schema, so an invalid argument is rejected before any query runs. |
| **Golden-value tests** | Assertions use exact expected numbers from the seed data, so a silent change to a query or the schema fails loudly. |
| **Static guards over source** | Read-only-ness and credential stripping are asserted against the source text, so a claim in the documentation cannot quietly become false. |
| **`pg` (node-postgres) over an HTTP driver** | Direct SQL keeps the queries readable and the parameterisation obvious; the trade-off is one connection per call, which the Workers runtime requires anyway. |
| **Sample data in a migration** | The seed is deterministic and re-runnable, so every environment produces the same golden values. |

---

## 8. AI tools disclosure

This project was developed with **AI assistance**. An AI coding agent (an OpenCode session using a large language model) wrote the code, the tests and parts of this documentation.

The human contribution was: setting the requirements and the six-tool scope; making the technical decisions in §7; reviewing each change; running and interpreting the verification in §6.3; and approving both the deployment and the public, unauthenticated endpoint.

The AI-generated code was **reviewed rather than written line by line by the human**; not every file was independently authored by the human. Nothing in this document should be read as a claim of sole or primary authorship of the implementation.
