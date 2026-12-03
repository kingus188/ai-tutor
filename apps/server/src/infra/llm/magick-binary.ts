import { readFile } from "node:fs/promises";

export const loadMagickWasm = () =>
  readFile(
    new URL(import.meta.resolve("@imagemagick/magick-wasm/magick.wasm")),
  );
