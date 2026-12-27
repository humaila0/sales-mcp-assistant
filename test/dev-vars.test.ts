import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDevVar, resolveDatabaseUrl } from "../scripts/lib.mjs";

/**
 * loadDevVar() is the reader that db:migrate, db:ping and the test runner all
 * share, and by default it reads this project's real .dev.vars — the file
 * holding a live connection string. So every test below passes its own
 * throwaway file: no test reads the real one, and none can clobber it.
 *
 * What is being protected is the agreement between the two readers. This
 * script takes the first entry for a key; the Worker's dotenv-style parser
 * takes the last. If they ever silently disagree, scripts migrate one database
 * while the Worker queries another.
 */

let tempDir: string;

beforeAll(() => {
  tempDir = path.join(os.tmpdir(), `dev-vars-test-${process.pid}-${Date.now()}`);
  mkdirSync(tempDir, { recursive: true });
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

/** Writes the given lines to a fresh throwaway file and returns its path. */
function writeVars(lines: string[]): string {
  const file = path.join(tempDir, `vars-${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

/** Runs `fn` and returns the message of whatever it threw, or null. */
function messageOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Runs `fn` and returns the error's `code` (EISDIR, ENOENT, …), or null. */
function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : null;
  }
}

describe("loadDevVar", () => {
  it("returns the value of a single matching entry", () => {
    const file = writeVars([
      "OTHER_KEY=not-this-one",
      "DATABASE_URL=postgresql://user:alpha@host-a/db-a",
      "TRAILING=yes",
    ]);

    expect(loadDevVar("DATABASE_URL", file)).toBe("postgresql://user:alpha@host-a/db-a");
    expect(loadDevVar("OTHER_KEY", file)).toBe("not-this-one");
    // A key that simply is not in the file is "unset", not an error.
    expect(loadDevVar("NOT_PRESENT", file)).toBeUndefined();
  });

  it("throws when the same key is defined twice", () => {
    const file = writeVars([
      "DATABASE_URL=first-value",
      "OTHER_KEY=in-between",
      "DATABASE_URL=second-value",
    ]);

    // The loop must keep going after the first match, or this branch below is
    // unreachable and the duplicate is swallowed exactly as it used to be.
    expect(messageOf(() => loadDevVar("DATABASE_URL", file))).toMatch(/more than once/);
  });

  it("names both line numbers but never the values", () => {
    const secretA = "SECRET-ALPHA-shall-not-appear";
    const secretB = "SECRET-BRAVO-shall-not-appear";
    const file = writeVars([
      `DATABASE_URL=${secretA}`, // line 1
      "UNRELATED=1", // line 2
      `DATABASE_URL=${secretB}`, // line 3
    ]);

    const message = messageOf(() => loadDevVar("DATABASE_URL", file));
    expect(message).not.toBeNull();
    expect(message).toContain("line 1");
    expect(message).toContain("line 3");
    expect(message).not.toContain(secretA);
    expect(message).not.toContain(secretB);
    // Nor any part of a connection string: no host, no user, no password.
    expect(message).not.toContain("SECRET");
    expect(message).not.toContain("postgresql://");
  });

  it("treats a missing file as unset, so the environment can take over", () => {
    const missing = path.join(tempDir, "no-such-file.env");
    expect(loadDevVar("DATABASE_URL", missing)).toBeUndefined();

    // resolveDatabaseUrl() reads the environment first, so with it set the
    // real .dev.vars is never opened — which is the only reason this call is
    // safe here. Clearing the environment instead would read the real file.
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "from-the-environment";
    try {
      expect(resolveDatabaseUrl()).toBe("from-the-environment");
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });

  it("does not swallow a file it cannot read for some other reason", () => {
    // Reading a directory fails with EISDIR, not ENOENT. Only ENOENT means
    // "there is no .dev.vars yet"; anything else is a real failure that must
    // reach the caller, or a broken setup looks like a missing one.
    const code = codeOf(() => loadDevVar("DATABASE_URL", tempDir));
    expect(code).not.toBeNull();
    expect(code).not.toBe("ENOENT");
    expect(code).toBe("EISDIR");
  });
});
