import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Relative asset paths, so the built bundle can be served from any folder or embedded elsewhere.
  base: "./",
  server: {
    host: "127.0.0.1",
    proxy: { "/api": "http://127.0.0.1:4780" },
  },
});
