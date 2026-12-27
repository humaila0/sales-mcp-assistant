import { Client } from "pg";

/**
 * The business database: Neon Postgres, reached from the Worker with
 * node-postgres (the driver Neon recommends).
 *
 * Why one connection per call instead of a module-level pool: the Workers
 * runtime ties a TCP socket to the request that created it. Cloudflare's docs
 * put it plainly — sockets "cannot be created in global scope and shared
 * across requests" — and crossing contexts fails at runtime with "Cannot
 * perform I/O on behalf of a different request". So a connection is opened
 * inside the tool call that needs it and closed before the call returns:
 * no socket, and no row, ever outlives its request.
 */

/** Strips credentials from a message before it can reach a log or a tool result. */
export function safeMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\/\/[^@\s]*@/g, "//***@");
}

/**
 * Runs `fn` with one dedicated connection and always closes it afterwards,
 * whether `fn` succeeds or fails. Every query in the Worker goes through
 * here, so no request can ever touch a socket another request opened.
 */
export async function withClient<T>(
  env: Env,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .dev.vars for local runs, or as a cf secret before deploying.",
    );
  }

  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000, // a dead endpoint must never hang a tool call
    // Bound on the query itself, not just the handshake: a runaway statement is
    // cancelled after 10s instead of holding the request open. Postgres reports
    // it as SQLSTATE 57014 ("canceling statement due to statement timeout"),
    // which the tool handlers return as a normal recoverable tool error after
    // safeMessage() has stripped any credentials.
    statement_timeout: 10_000,
  });

  // True once we start closing. Socket teardown errors from our own end()
  // (e.g. "This socket has been closed." when the server closed first) are
  // expected noise; anything before that is a real failure worth logging.
  let shuttingDown = false;

  // Without this, a dropped connection becomes an unhandled 'error' event
  // that crashes the request holding it. The failure is logged instead.
  client.on("error", (err: Error) => {
    if (shuttingDown) return;
    console.error(`[neon] connection error: ${safeMessage(err)}`);
  });

  try {
    await client.connect();
    return await fn(client);
  } finally {
    shuttingDown = true; // set before end(), so teardown races are covered
    await client.end().catch(() => {});
  }
}

/**
 * Runs one parameterized query on its own connection and returns the rows.
 * Parameters keep data separate from SQL, so a value containing a quote can
 * never change the query's meaning — the model never writes SQL, and neither
 * does a string.
 */
export async function query<T = Record<string, unknown>>(
  env: Env,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withClient(env, async (client) => {
    const result = await client.query(text, params);
    return result.rows as T[];
  });
}

export type PingResult =
  | { ok: true; serverTime: string }
  | { ok: false; error: string };

/**
 * Safe connection test: one cheap query with a bounded timeout that reports a
 * structured result instead of throwing. The error text is credential-stripped,
 * so a failure can be shown or logged without leaking the connection string.
 */
export async function ping(env: Env): Promise<PingResult> {
  if (!env.DATABASE_URL) {
    return {
      ok: false,
      error:
        "DATABASE_URL is not configured. Set it in .dev.vars for local runs, or as a cf secret before deploying.",
    };
  }
  try {
    const rows = await query<{ now: string }>(env, "SELECT now()::text AS now");
    return { ok: true, serverTime: rows[0].now };
  } catch (err) {
    return { ok: false, error: safeMessage(err) };
  }
}
