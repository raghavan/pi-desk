import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The browser bundle lives in src/client. The Node server (src/server) is not
// bundled: Node 24 runs its TypeScript directly by stripping the types.
export default defineConfig({
  root: "src/client",
  plugins: [react()],
  build: { outDir: "../../dist/client", emptyOutDir: true },
  test: { root: ".", globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"], include: ["src/**/*.test.ts", "test/**/*.test.ts"], environment: "node" },
});
