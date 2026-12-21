import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.TWIGGY_API ?? "http://localhost:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": { target: api, changeOrigin: true }, "/mcp": { target: api, changeOrigin: true } },
  },
});
