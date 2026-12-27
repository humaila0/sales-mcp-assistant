#!/usr/bin/env node
/**
 * Applies the numbered SQL files in db/migrations/ to the database
 * DATABASE_URL points at — your Neon branch.
 *
 * The runner lives in this project rather than in a hosted tool so the same
 * files apply to any branch the URL names (a dev branch now, a fresh branch
 * or production later) and so you can read every line of it.
 *
 * Each file runs in its own transaction and is recorded in schema_migrations,
 * so a migration applies exactly once, in filename order, and a failure
 * leaves the database exactly as it was.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { projectDir, requireDatabaseUrl, safeMessage } from "./lib.mjs";

const migrationsDir = path.join(projectDir, "db", "migrations");
const files = readdirSync(migrationsDir)
  .filter((file) => file.endsWith(".sql"))
  .sort(); // 0001_…, 0002_… — lexicographic order is numeric order here

const url = requireDatabaseUrl();
const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });

try {
  await client.connect();

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const { rows } = await client.query("SELECT filename FROM schema_migrations");
  const alreadyApplied = new Set(rows.map((row) => row.filename));

  let applied = 0;
  for (const file of files) {
    if (alreadyApplied.has(file)) {
      console.log(`skip   ${file} (already applied)`);
      continue;
    }

    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`apply  ${file}`);
      applied += 1;
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`FAILED ${file}: ${safeMessage(err)}`);
      process.exitCode = 1;
      break;
    }
  }

  console.log(
    applied === 0
      ? "Nothing to do: the database is up to date."
      : `Done: ${applied} migration(s) applied.`,
  );
} catch (err) {
  console.error(`Could not reach the database: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
