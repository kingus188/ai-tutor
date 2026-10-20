import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node22",
  // node:sqlite 只能通过 node: 前缀导入，不能改写为第三方 sqlite 包。
  removeNodeProtocol: false,
  clean: true,
  // 合成一个文件，部署时只复制 index.js
  splitting: false,
  // 所有依赖都打进 dist/index.js，部署时只需要 Node，不需要 node_modules
  noExternal: [/.*/],
  esbuildOptions(options) {
    options.legalComments = "inline";
  },
  // 部分依赖是 CommonJS，打进 ESM 产物后仍会调用 require，这里补一个
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
