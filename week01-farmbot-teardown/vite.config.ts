import { resolve } from "node:path";
import { defineConfig } from "vite";

const web = resolve(import.meta.dirname, "src/web");

export default defineConfig({
  root: web,
  publicDir: resolve(web, "public"),
  build: {
    outDir: resolve(import.meta.dirname, "dist/web"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(web, "index.html"),
        mapping: resolve(web, "mapping.html"),
      },
    },
  },
  server: {
    // `npm run dev:web` against an API running on 127.0.0.1:8080.
    proxy: { "/api": "http://127.0.0.1:8080", "/healthz": "http://127.0.0.1:8080" },
  },
});
