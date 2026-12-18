import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // Local mode while developing: the page's /local requests go to `pnpm agent local`.
    proxy: { "/local": "http://127.0.0.1:8787" },
  },
  build: { target: "es2022" },
});
