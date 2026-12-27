import { bindings, defineConfig } from "cf/config";

// Secrets stay out of this file: `cf dev` reads the git-ignored .dev.vars
// locally, and `cf deploy --secrets-file` uploads them. This Worker has one
// secret, DATABASE_URL (the Neon connection string), declared here but never
// valued here — `cf dev` fills it from .dev.vars, and production from the
// deploy secrets file. Every table lives in Neon, so the Worker needs no
// other binding from Cloudflare.
export default defineConfig({
  worker: {
    name: "sales-mcp-assistant",
    // Created 2026-12-26 (UTC). No nodejs_compat flag: Node.js compatibility
    // is on by default for compatibility dates from 2026-08-04.
    compatibilityDate: "2026-12-26",
    entrypoint: "src/index.ts",
    env: {
      // A declaration only: the value comes from .dev.vars (local dev) or the
      // deploy secrets file (production). Without it, cf dev never injects
      // the .dev.vars value into the Worker's env.
      DATABASE_URL: bindings.secret(),
    },
  },
});
