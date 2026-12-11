import { defineConfig, type Plugin } from "vitest/config";

// The dev server injects inline scripts for hot reload, so the strict policy is added to the
// built page only. Everything the page loads is its own hashed JS and CSS plus a data: icon.
const csp: Plugin = {
  name: "content-security-policy",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler: (html) =>
      html.replace(
        '<meta name="referrer"',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'">\n    <meta name="referrer"`,
      ),
  },
};

// Relative base so the same build works at /AD371/week09-finops/calculator/ on Pages
// and at / under `vite preview` or any static server.
export default defineConfig({
  base: "./",
  plugins: [csp],
  build: {
    outDir: "../site/week09-finops/calculator",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
