import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "commands/index": "src/commands/index.ts",
    "guards/index": "src/guards/index.ts",
    "audit/index": "src/audit/index.ts",
    "errors/index": "src/errors/index.ts",
    "client/index": "src/client/index.ts",
    "transport/index": "src/transport/index.ts",
    "compaction/index": "src/compaction/index.ts",
    "testing/index": "src/testing/index.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  sourcemap: true,
  clean: true,
  dts: true,
});
