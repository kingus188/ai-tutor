import {
  AlphaAction,
  MagickColors,
  ImageMagick,
  initializeImageMagick,
  MagickFormat,
  MagickImageInfo,
  MagickReadSettings,
  Orientation,
  MagickGeometry,
  ResourceLimits,
} from "@imagemagick/magick-wasm";
import { AppError } from "../../http/errors";
import { loadMagickWasm } from "./magick-binary";

// The decoded image is bounded by this edge length and total pixel count.
const MAX_DECODED_EDGE = 8192;
const MAX_DECODED_PIXELS = 16_000_000;
// The crop box addresses the image in a normalized 0-1000 space on both axes.
export const CROP_COORDINATE_SCALE = 1000;
// JPEG quality used when an image is re-encoded for the model.
const JPEG_QUALITY = 85;

let ready: Promise<void> | undefined;
function initialize() {
  return (ready ??= loadMagickWasm().then(async (wasm) => {
    await initializeImageMagick(wasm);
    ResourceLimits.width = BigInt(MAX_DECODED_EDGE);
    ResourceLimits.height = BigInt(MAX_DECODED_EDGE);
    ResourceLimits.memory = 256n * 1024n * 1024n;
    ResourceLimits.disk = 0n;
    ResourceLimits.listLength = 2n;
  }));
}

// Small pages keep their native resolution; each larger page shares the pixels left over.
export function pagePixelLimit(
  areas: number[],
  total: number,
  perPage: number,
) {
  let remaining = total;
  const sorted = [...areas].sort((a, b) => a - b);
  for (const [index, area] of sorted.entries()) {
    const share = Math.min(
      perPage,
      Math.floor(remaining / (areas.length - index)),
    );
    if (area >= share) return share;
    remaining -= area;
  }
  return perPage;
}

// A metadata-free, decoded PNG can be forwarded losslessly at its native size.
function plainPng(data: Buffer) {
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    const kind = data.toString("ascii", offset + 4, offset + 8);
    offset += length + 12;
    if (kind === "IEND") return length === 0 && offset === data.length;
    if (!["IHDR", "PLTE", "IDAT", "tRNS"].includes(kind)) return false;
  }
  return false;
}

// Keep compressed scans intact when removing APP/COM metadata from an upright JPEG.
// APP14 affects color interpretation, so use the decoder for that case.
function cleanJpeg(data: Buffer) {
  let offset = 2,
    keep = 0;
  const spans: Buffer[] = [];
  while (offset + 1 < data.length && data[offset] === 255) {
    const start = offset;
    while (data[offset] === 255) offset++;
    const marker = data[offset++];
    if (marker === 0xd9)
      return Buffer.concat([...spans, data.subarray(keep, offset)]);
    if (offset + 2 > data.length || marker === 0xee) return;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      spans.push(data.subarray(keep, start));
      keep = offset + length;
    }
    offset += length;
    if (marker !== 0xda) continue;
    while (offset < data.length) {
      offset = data.indexOf(255, offset);
      if (offset < 0) return;
      let next = offset + 1;
      while (data[next] === 255) next++;
      if (data[next] !== 0 && !(data[next] >= 0xd0 && data[next] <= 0xd7))
        break;
      offset = next + 1;
    }
  }
}

export async function modelImage(
  data: Buffer,
  mime: string,
  maxPixels: number,
  box?: readonly [number, number, number, number],
  maxBytes = Infinity,
) {
  await initialize();
  const format =
    mime === "image/jpeg"
      ? MagickFormat.Jpeg
      : mime === "image/png"
        ? MagickFormat.Png
        : mime === "image/webp"
          ? MagickFormat.WebP
          : undefined;
  if (!format) throw new AppError(400, "INVALID_IMAGE", "图片格式不支持");
  const settings = new MagickReadSettings({ format, frameCount: 1 });
  try {
    const info = MagickImageInfo.create(data, settings);
    if (
      !info.width ||
      !info.height ||
      info.width > MAX_DECODED_EDGE ||
      info.height > MAX_DECODED_EDGE ||
      info.width * info.height > MAX_DECODED_PIXELS
    )
      throw new AppError(413, "IMAGE_DIMENSIONS_EXCEEDED", "图片尺寸超过上限");
    return ImageMagick.read(data, settings, (image) => {
      const source = {
        width: image.width,
        height: image.height,
        orientation: image.orientation,
      };
      if (
        !box &&
        data.length <= maxBytes &&
        format === MagickFormat.Png &&
        image.width * image.height <= maxPixels &&
        plainPng(data)
      )
        return {
          source,
          mime,
          reduced: false,
          width: image.width,
          height: image.height,
          data: data.toString("base64"),
        };
      if (
        !box &&
        format === MagickFormat.Jpeg &&
        image.width * image.height <= maxPixels &&
        (image.orientation === Orientation.Undefined ||
          image.orientation === Orientation.TopLeft)
      ) {
        const clean = cleanJpeg(data);
        if (clean && clean.length <= maxBytes)
          return {
            source,
            mime,
            reduced: false,
            width: image.width,
            height: image.height,
            data: clean.toString("base64"),
          };
      }
      image.autoOrient();
      if (box) {
        const x = Math.floor((box[0] * image.width) / CROP_COORDINATE_SCALE),
          y = Math.floor((box[1] * image.height) / CROP_COORDINATE_SCALE);
        image.crop(
          new MagickGeometry(
            x,
            y,
            Math.ceil((box[2] * image.width) / CROP_COORDINATE_SCALE) - x,
            Math.ceil((box[3] * image.height) / CROP_COORDINATE_SCALE) - y,
          ),
        );
      }
      const scale = Math.min(
        1,
        Math.sqrt(maxPixels / (image.width * image.height)),
      );
      if (scale < 1)
        image.resize(
          Math.max(1, Math.floor(image.width * scale)),
          Math.max(1, Math.floor(image.height * scale)),
        );
      image.strip();
      image.quality = JPEG_QUALITY;
      let encoded = image.write(format, (bytes) => Buffer.from(bytes));
      let outputMime = mime;
      const requiredByteReduction = encoded.length > maxBytes;
      if (requiredByteReduction) {
        image.backgroundColor = MagickColors.White;
        image.alpha(AlphaAction.Remove);
        outputMime = "image/jpeg";
        encoded = image.write(MagickFormat.Jpeg, (bytes) => Buffer.from(bytes));
        while (encoded.length > maxBytes) {
          const factor = Math.min(0.85, Math.sqrt(maxBytes / encoded.length));
          if (image.width <= 1 && image.height <= 1)
            throw new AppError(
              413,
              "MODEL_IMAGES_TOO_LARGE",
              "Image exceeds model budget",
            );
          image.resize(
            Math.max(1, Math.floor(image.width * factor)),
            Math.max(1, Math.floor(image.height * factor)),
          );
          encoded = image.write(MagickFormat.Jpeg, (bytes) =>
            Buffer.from(bytes),
          );
        }
      }
      return {
        source,
        mime: outputMime,
        reduced:
          scale < 1 ||
          requiredByteReduction ||
          image.width * image.height < info.width * info.height,
        width: image.width,
        height: image.height,
        data: encoded.toString("base64"),
      };
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(400, "INVALID_IMAGE", "无法读取上传的图片");
  }
}
