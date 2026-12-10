import { createLogger, type Logger, type Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

const fallbackLogger = createLogger("error", { allowClearScreen: false });
const frontendLogger: Logger = {
  info(message) {
    if (/\b(?:hmr update|page reload)\b/i.test(message)) {
      process.stdout.write(`[frontend] ${message.trim().replace(/^\[vite\]\s*/i, "")}\n`);
    }
  },
  warn() {},
  warnOnce() {},
  error(message, options) { fallbackLogger.error(message, options); },
  clearScreen(type) { fallbackLogger.clearScreen(type); },
  hasErrorLogged(error) { return fallbackLogger.hasErrorLogged(error); },
  get hasWarned() { return fallbackLogger.hasWarned; },
  set hasWarned(_value: boolean) {},
};
const frontendStatus: Plugin = {
  name: "siem-frontend-terminal-status",
  configureServer(server) {
    server.httpServer?.once("listening", () => {
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") return;
      const host = address.address === "0.0.0.0" || address.address === "::" ? "localhost" : address.address;
      const urlHost = host.includes(":") ? `[${host}]` : host;
      const protocol = server.config.server.https ? "https" : "http";
      process.stdout.write(`[frontend] ready at ${protocol}://${urlHost}:${address.port}/\n`);
    });
  },
};

export default defineConfig({
  customLogger: frontendLogger,
  plugins: [react(), frontendStatus],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8000",
        changeOrigin: false,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom", "react-router-dom"],
          charts: ["recharts"],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
