import { createLogger, type Logger } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

const fallbackLogger = createLogger("error", { allowClearScreen: false });
const frontendLogger: Logger = {
  info(message) {
    const local = message.match(/Local:\s*(https?:\/\/\S+)/i)?.[1];
    if (local) process.stdout.write(`[frontend] ready at ${local}\n`);
    else if (/\b(?:hmr update|page reload)\b/i.test(message)) {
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

export default defineConfig({
  customLogger: frontendLogger,
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: { port: 5173 },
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
