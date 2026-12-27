#!/usr/bin/env node
/**
 * Asks the database for the server's current time — the cheapest possible
 * proof that credentials, network and TLS are all right. The connection
 * string is never printed; failures are stripped of credentials first.
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const url = requireDatabaseUrl();
const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });

try {
  await client.connect();
  const { rows } = await client.query("SELECT now() AS now");
  console.log(`OK — the database answered at ${rows[0].now.toISOString()}.`);
} catch (err) {
  console.error(`Could not reach the database: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
