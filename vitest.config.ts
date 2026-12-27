import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { resolveDatabaseUrl } from "./scripts/lib.mjs";
import { PLACEHOLDER_DATABASE_URL } from "./test/support/db-url.ts";

/**
 * Tests run inside the Workers runtime with the Worker from
 * cloudflare.config.ts loaded as the main worker (config: true), and no
 * network to Cloudflare at all (remoteBindings: false).
 *
 * The Worker's only secret, DATABASE_URL, is exported here as a plain
 * binding — read from the environment or the git-ignored .dev.vars, never
 * printed. When neither is set (a fresh clone), a clearly unroutable
 * placeholder keeps the binding defined, and test/inventory.test.ts skips
 * itself; the no-database tests still run everywhere.
 */
const databaseUrl = resolveDatabaseUrl() ?? PLACEHOLDER_DATABASE_URL;

export default defineConfig({
  test: { testTimeout: 30_000, fileParallelism: false },
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        // Pinned below cloudflare.config.ts's date: the local workerd build
        // must support the date, and its clock can lag the real one.
        compatibilityDate: "2026-12-07",
        bindings: { DATABASE_URL: databaseUrl },
      },
    }),
  ],
});
