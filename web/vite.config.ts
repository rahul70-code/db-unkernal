import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  worker: { format: "es" },
  // The bridge's CSP forbids data: URLs, so never inline assets.
  build: { assetsInlineLimit: 0 },
});
