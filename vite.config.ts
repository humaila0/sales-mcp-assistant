import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Cloudflare's Vite plugin builds and runs the Worker. `cf dev`, `cf build`
// and `cf deploy` all go through this config, so there is no wrangler.jsonc.
export default defineConfig({
  plugins: [cloudflare()],
});
