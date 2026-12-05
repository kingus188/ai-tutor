import { createRequire } from "node:module";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/migrate.ts", "src/backfill-titles.ts"],
  format: ["esm"],
  target: "node22",
  // 保留 node: 前缀导入，避免被改写成同名第三方包。
  removeNodeProtocol: false,
  clean: true,
  // 合成一个文件，部署时只复制 index.js
  splitting: false,
  // 所有依赖都打进 dist/index.js，部署时只需要 Node，不需要 node_modules
  noExternal: [/.*/],
  // The standalone Node package and both Docker architectures use the same portable codec.
  esbuildPlugins: [{
    name: "embed-image-codec",
    setup(build) {
      build.onLoad({ filter: /[\\/]magick-binary\.ts$/ }, () => ({
        contents: 'import wasm from "@imagemagick/magick-wasm/magick.wasm"; export const loadMagickWasm = async () => wasm;',
        resolveDir: process.cwd(),
      }));
      build.onResolve({ filter: /magick-wasm\/magick\.wasm$/ }, () => ({
        path: createRequire(import.meta.url).resolve("@imagemagick/magick-wasm/magick.wasm"),
      }));
    },
  }],
  loader: { ".wasm": "binary" },
  esbuildOptions(options) {
    options.legalComments = "inline";
  },
  // 部分依赖是 CommonJS，打进 ESM 产物后仍会调用 require，这里补一个
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
