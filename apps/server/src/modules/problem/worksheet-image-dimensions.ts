import { AppError } from "../../http/errors";

export const MAX_IMAGE_EDGE = 8192;
export const MAX_IMAGE_PIXELS = 16_000_000;
// GPT-6.2 Sol measurements: one 1920×2560 page; thirty 1280×1707 pages.
const SINGLE_PAGE_MODEL_PIXELS = 1920 * 2560;
const WORKSHEET_MODEL_PIXELS = 30 * 1280 * 1707;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

// The caller supplies upright previews. Read their encoded grid without allocating a raster.
function jpegDimensions(bytes: Buffer) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0x01) continue; // TEM has no length field.
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    // SOF markers carry height and width; DHT, JPG and DAC in this range do not.
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (length < 11 || length !== 8 + 3 * bytes[offset + 7]) return;
      return {
        width: bytes.readUInt16BE(offset + 5),
        height: bytes.readUInt16BE(offset + 3),
      };
    }
    offset += length;
  }
}

export function worksheetImageDimensions(dataUrl: string, pageCount: number) {
  const start = dataUrl.indexOf(",") + 1;
  let size;
  if (dataUrl.startsWith("data:image/png;")) {
    // 44 base64 characters contain the signature and complete IHDR chunk.
    const header = Buffer.from(dataUrl.slice(start, start + 44), "base64");
    if (
      header.length >= 33 &&
      header.subarray(0, 8).equals(pngSignature) &&
      header.readUInt32BE(8) === 13 &&
      header.toString("latin1", 12, 16) === "IHDR"
    ) {
      size = {
        width: header.readUInt32BE(16),
        height: header.readUInt32BE(20),
      };
    }
  } else {
    size = jpegDimensions(Buffer.from(dataUrl.slice(start), "base64"));
  }
  if (!size?.width || !size.height)
    throw new AppError(
      400,
      "INVALID_ANALYSIS_IMAGE",
      "无法读取 JPEG 或 PNG 图片尺寸",
    );
  if (
    size.width > MAX_IMAGE_EDGE ||
    size.height > MAX_IMAGE_EDGE ||
    size.width * size.height > MAX_IMAGE_PIXELS
  )
    throw new AppError(
      413,
      "ANALYSIS_IMAGE_DIMENSIONS_EXCEEDED",
      "上传的分析图片尺寸超限",
    );
  const maxPixels = Math.min(
    SINGLE_PAGE_MODEL_PIXELS,
    Math.floor(WORKSHEET_MODEL_PIXELS / pageCount),
  );
  if (size.width * size.height > maxPixels)
    throw new AppError(
      413,
      "ANALYSIS_PIXEL_BUDGET_EXCEEDED",
      "分析图片超过本次页数对应的像素预算",
    );
  return size;
}
