# Sales MCP Assistant

A small, **read-only** MCP server that answers questions about a distributor's inventory and sales. It runs as a Cloudflare Worker, reads from a Neon PostgreSQL database seeded with sample data, and exposes six tools over Streamable HTTP at `/mcp`.

| | |
|---|---|
| **What it is** | A remote MCP server with six read-only tools over inventory and sales data |
| **Hosting** | Cloudflare Workers |
| **Transport** | Streamable HTTP at `/mcp` |
| **Database** | Neon PostgreSQL (sample data) |
| **Status** | Deployed and tested; **no authentication** — public to anyone with the URL |

## The six MCP tools

| Tool | What it answers | Example call |
|---|---|---|
| `search_products` | Products matching a keyword or SKU, with price and stock | `query: "mango"` → 1 product |
| `get_product_details` | Full details for one product | `sku: "BEV-1002"` |
| `check_stock` | Whether enough stock exists for a requested quantity | `BEV-1003`, quantity `100` → enough |
| `get_low_stock_products` | Items at or below their own reorder level, lowest first | 5 products |
| `get_inventory_summary` | Product count, units on hand, stock value, low/out counts | 10 products, 588 units, `2020.50` |
| `get_sales_summary` | Revenue, orders, units and average order value for a date range | Oct 2026 → `371.25`, 2 orders, 49 units |

Every tool returns a short text summary for the model **and** `structuredContent` for a client that wants to render it.

## Architecture

```
   ChatGPT / Claude
   (custom connector)
           │
           │  Streamable HTTP  →  POST /mcp
           ▼
   ┌───────────────────────────────┐
   │  Cloudflare Worker            │
   │  sales-mcp-assistant          │
   │    • MCP server (tools/list,  │
   │      tools/call)              │
   │    • Zod input validation     │
   │    • parameterised SQL        │
   │    • credential-safe errors   │
   └───────────────┬───────────────┘
                   │  one Postgres connection per call
                   ▼
   ┌───────────────────────────────┐
   │  Neon PostgreSQL              │
   │  products, orders,           │
   │  order_items, stock          │
   └───────────────────────────────┘
```

A client connects over Streamable HTTP. The Worker validates the arguments against a Zod schema, runs a read-only, parameterised query scoped to a fixed tenant, and returns the result. The connection to Neon is opened and closed inside the tool call, so no socket or row outlives its request.

## Tech stack

| Area | Choice |
|---|---|
| Language | TypeScript (strict mode) |
| Runtime / hosting | Cloudflare Workers |
| MCP SDK | `@modelcontextprotocol/server` (v2) |
| Validation | Zod 4 — one schema per tool input and output |
| Database | Neon PostgreSQL, via `pg` (node-postgres) |
| Build / CLI | Vite + the Cloudflare CLI (`cf`) |
| Tests | Vitest with Cloudflare's Vitest plugin (runs in the Workers runtime) |

## Setup

**Prerequisites:** Node.js 24 or later and npm, a Cloudflare account (to deploy), and a Neon account (a PostgreSQL database).

**Environment variable:** `DATABASE_URL` is the only secret — the Neon connection string. It lives in `.dev.vars` for local work and in `.deploy.secrets` for a deploy. Both are git-ignored and never committed; no value is stored in this repository.

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars

npm install                 # install dependencies
npm run db:migrate          # create the tables and seed the sample data
npm run dev                 # local server at http://localhost:5173/mcp
```

`npm run db:migrate` is safe to run repeatedly. To deploy:

```powershell
npm run deploy -- --secrets-file .deploy.secrets
Remove-Item .deploy.secrets      # remove the secrets file once the deploy succeeds
```

## Test results

```powershell
npm run typecheck      # cf workers types && tsc
npm test               # vitest run
npm run db:ping        # verify database connectivity
```

| Check | Result |
|---|---|
| TypeScript typecheck | **Passed** |
| Automated tests | **38 / 38 passed across 5 test files** |
| Database connectivity | **Passed** (`npm run db:ping`) |
| All 6 MCP tools | **Tested successfully against the deployed Worker** |

The 38 automated tests are Vitest suites that run locally in the Workers runtime. They cover the tool contract and annotations, Zod boundary validation, a static guard that no SQL statement writes or escapes the tenant scope, the secrets-file reader, and golden values from the sample data.

**Integration testing** (separate from the automated tests): the **deployed** MCP server was connected and tested with both the **ChatGPT (GPT) custom connector** and the **Claude custom connector**. Both integrations successfully executed **inventory summary**, **product search**, and **low-stock product** queries. These were manual end-to-end checks of the live server; they did not run the 38 automated tests above.

## Live MCP server

| | |
|---|---|
| **Public MCP endpoint** | `https://sales-mcp-assistant.humailafarooq77.workers.dev/mcp` |
| **Transport** | Streamable HTTP (JSON-RPC over `POST`, `text/event-stream` responses) |
| **Hosting** | Cloudflare Workers |
| **Worker URL** | `https://sales-mcp-assistant.humailafarooq77.workers.dev` |

Add the endpoint as a custom MCP server in ChatGPT's connector settings and in Claude's custom connector settings, choosing **Streamable HTTP** as the transport. No authentication is required, and none is supported.

```powershell
npx @modelcontextprotocol/inspector --cli https://sales-mcp-assistant.humailafarooq77.workers.dev/mcp --method tools/list
npx @modelcontextprotocol/inspector --cli https://sales-mcp-assistant.humailafarooq77.workers.dev/mcp --method tools/call --tool-name get_inventory_summary
```

Local development uses `http://localhost:5173/mcp` after `npm run dev`.

---

Detailed design, schema, security and testing notes: **[PROJECT_DOCUMENTATION.md](PROJECT_DOCUMENTATION.md)**

**License:** no license has been specified for this folder yet.
