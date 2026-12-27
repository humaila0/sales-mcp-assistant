/**
 * A connection string nothing can be reached through: localhost, port 1
 * (refused instantly), a database that does not exist. vitest.config.ts
 * exports it as the DATABASE_URL binding when the real one is missing, so
 * the binding always exists — and test/inventory.test.ts matches it to skip
 * the tests that need the sample data. Shared by both files so the match
 * can never drift.
 */
export const PLACEHOLDER_DATABASE_URL =
  "postgresql://placeholder:placeholder@localhost:1/placeholder";

/** True when DATABASE_URL is the placeholder, i.e. no real database is configured. */
export function isPlaceholderDatabaseUrl(url: string | undefined): boolean {
  return url === PLACEHOLDER_DATABASE_URL;
}
