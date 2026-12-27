import { describe, expect, it } from "vitest";
import inventorySource from "../src/db/inventory.ts?raw";

/**
 * "Read-only by design" is a claim about the SQL, so check it mechanically
 * instead of by eye. src/db/inventory.ts is the only place a statement may
 * live (its own header says so), so a write keyword there means a tool could
 * write. Comments are stripped first, so prose can never trip the guard.
 */

/** Removes block comments and line comments, leaving code and SQL untouched. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** Statement shapes that would write data, change the schema, or lock rows. */
const WRITE_PATTERNS: Array<[string, RegExp]> = [
  ["INSERT INTO", /\bINSERT\s+INTO\b/i],
  ["UPDATE", /\bUPDATE\s+[A-Za-z_]/i],
  ["DELETE FROM", /\bDELETE\s+FROM\b/i],
  ["TRUNCATE", /\bTRUNCATE\b/i],
  ["DROP", /\bDROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW|COLUMN)\b/i],
  ["ALTER TABLE", /\bALTER\s+TABLE\b/i],
  ["CREATE", /\bCREATE\s+(TABLE|INDEX|VIEW|SCHEMA|DATABASE|ROLE)\b/i],
  ["GRANT", /\bGRANT\b/i],
  ["REVOKE", /\bREVOKE\b/i],
  ["SELECT ... FOR UPDATE", /\bFOR\s+UPDATE\b/i],
];

describe("the SQL layer is read-only", () => {
  const sql = withoutComments(inventorySource);

  it("reads real source, so the guard can never pass on an empty file", () => {
    expect(inventorySource.length).toBeGreaterThan(500);
    expect(inventorySource).toContain("SELECT");
    expect(inventorySource).toContain("FROM products");
  });

  it("contains no statement that writes, locks, or changes the schema", () => {
    for (const [label, pattern] of WRITE_PATTERNS) {
      expect(pattern.test(sql), `found a ${label} statement in src/db/inventory.ts`).toBe(false);
    }
  });

  it("keeps every query scoped to the constant organization id", () => {
    // Each statement lives in one template literal, so the literals are the
    // unit to check — splitting on the word SELECT would cut the outer query
    // of getSalesSummary away from the subquery that carries its org filter.
    // Comments are already stripped, so backticks in prose cannot skew this.
    const literals = sql.split("`").filter((part, index) => index % 2 === 1);
    const statements = literals.filter((text) => /\bSELECT\b/i.test(text));

    expect(statements.length).toBeGreaterThanOrEqual(5);
    for (const statement of statements) {
      expect(statement, "a SELECT with no org_id filter").toContain("org_id");
    }
  });
});
