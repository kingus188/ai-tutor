import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node22",
  clean: true,
  // shared 包直接发布 TS 源码，需要打进产物里
  noExternal: ["@ai-tutor/shared"],
});
