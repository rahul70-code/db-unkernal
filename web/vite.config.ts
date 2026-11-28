import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  worker: { format: "es" },
  // PGlite locates its own WASM files; pre-bundling would break that.
  optimizeDeps: { exclude: ["@electric-sql/pglite"] },
  server: { fs: { allow: [".."] } },
  // The bridge's CSP forbids data: URLs, so never inline assets.
  build: { assetsInlineLimit: 0 },
});
