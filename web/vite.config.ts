import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Relative asset paths, so the built bundle can be served from any folder or embedded elsewhere.
  base: "./",
  // This computer only, and on the port asked for or not at all, never quietly on another.
  server: {
    host: "127.0.0.1",
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:4780" },
  },
  preview: { host: "127.0.0.1", strictPort: true },
});
