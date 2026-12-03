import { defineConfig } from "vite";

// Market Desk (the Robinhood Trenches app) sends no CORS headers, so the
// browser reaches its API through this dev server: /md/... -> Market Desk.
const MARKET_DESK = process.env.VITE_TRENCHES_URL ?? "http://127.0.0.1:8123";

export default defineConfig({
  worker: { format: "es" },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/md": { target: MARKET_DESK, changeOrigin: true, rewrite: (p) => p.replace(/^\/md/, "") } },
  },
  test: { environment: "node", include: ["tests/**/*.test.ts"] },
});
