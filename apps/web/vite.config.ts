import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * In the production build the page carries a Content-Security-Policy that makes
 * "your logs never leave your browser" enforceable: connect-src is none, so the
 * page cannot send data anywhere even if some code tried. Dev keeps no CSP
 * because Vite's hot reload needs inline scripts.
 */
const csp = (): Plugin => ({
  name: "muse-ledger-csp",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: {
        "http-equiv": "Content-Security-Policy",
        content:
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      },
      injectTo: "head-prepend",
    },
  ],
});

export default defineConfig({
  base: "./",
  plugins: [react(), csp()],
  build: { target: "es2022", modulePreload: { polyfill: false }, sourcemap: false },
});
