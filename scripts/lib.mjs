/**
 * Shared helpers for this project's database scripts (db:ping, db:migrate).
 * Everything that reads or sanitizes the connection string lives here in one
 * reviewable place — no script ever prints it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This project's folder, resolved from scripts/. */
export const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Reads one key from a dotenv-style vars file without printing anything from it.
 *
 * `filePath` defaults to this project's .dev.vars, so every existing caller
 * behaves exactly as before. It exists so a test can point at a throwaway
 * file instead: the real .dev.vars holds a live connection string, so no test
 * may read it, and certainly may not write to it.
 */
export function loadDevVar(name, filePath = path.join(projectDir, ".dev.vars")) {
  try {
    const text = readFileSync(filePath, "utf8");
    const label = path.basename(filePath);
    let value;
    let firstLine;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || match[1] !== name) continue;
      // Two entries for one key is the trap that sends the Worker to the wrong
      // database: this script reads the first occurrence, the Worker's
      // dotenv-style parser reads the last, so the two disagree in silence.
      // Fail loudly, naming the lines but never the values.
      if (firstLine !== undefined) {
        throw new Error(
          `${label} defines ${name} more than once (line ${firstLine} and line ${i + 1}). ` +
            `Keep exactly one ${name}= line so this script and the Worker read the same value.`,
        );
      }
      value = match[2].replace(/^["']|["']$/g, "");
      firstLine = i + 1;
    }
    return value;
  } catch (err) {
    // No .dev.vars yet: fall through to the environment. Anything else
    // (a duplicate key, an unreadable file) is a real problem and must not
    // be swallowed, or the two readers drift apart again.
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * The URL to use: the environment first, then .dev.vars. The result is never
 * logged — only whether it was found.
 */
export function resolveDatabaseUrl() {
  return process.env.DATABASE_URL || loadDevVar("DATABASE_URL");
}

/** The URL, or a clear error telling the learner what to do next. */
export function requireDatabaseUrl() {
  const url = resolveDatabaseUrl();
  if (!url) {
    console.error(
      "DATABASE_URL is not set.\n" +
        "Copy .dev.vars.example to .dev.vars and paste your Neon branch's\n" +
        "connection string on the DATABASE_URL line (keep the file out of Git).",
    );
    process.exit(1);
  }
  return url;
}

/** Strips credentials from a message before it can reach a log or a console. */
export function safeMessage(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\/\/[^@\s]*@/g, "//***@");
}
