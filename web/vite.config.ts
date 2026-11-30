import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Shown in the About popup.
const version = readFileSync(new URL("../Cargo.toml", import.meta.url), "utf8").match(/^version = "(.+)"/m)![1];

export default defineConfig({
  define: { __VERSION__: JSON.stringify(version) },
  plugins: [react()],
  worker: { format: "es" },
  // PGlite locates its own WASM files; pre-bundling would break that.
  optimizeDeps: { exclude: ["@electric-sql/pglite"] },
  server: { fs: { allow: [".."] } },
  // The bridge's CSP forbids data: URLs, so never inline assets.
  build: { assetsInlineLimit: 0 },
});
