import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@firstpick/pi-utils": fileURLToPath(new URL("./test-shims/firstpick-pi-utils.ts", import.meta.url)),
      "@earendil-works/pi-coding-agent": fileURLToPath(new URL("./test-shims/pi-coding-agent.ts", import.meta.url)),
      "@earendil-works/pi-tui": fileURLToPath(new URL("./test-shims/pi-tui.ts", import.meta.url)),
      "typebox": fileURLToPath(new URL("./test-shims/typebox.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["*.test.ts"],
  },
});
