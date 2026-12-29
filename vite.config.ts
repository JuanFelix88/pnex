import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  worker: { format: "es" },
  // Rollup drops a local enum binding in xterm 6's ESM requestMode (Vim DECRQM).
  resolve: { alias: [{ find: /^@xterm\/xterm$/, replacement: "@xterm/xterm/lib/xterm.js" }] },
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/target/**"],
    },
  },
});
