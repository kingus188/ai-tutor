import type { QuestionSplitBox, SplitQuestion } from "@ai-tutor/shared";

export const MAX_QUESTIONS = 30;
export const MAX_REGIONS = 8;
export const MAX_IMAGE_SIDE = 16_384;
export const MAX_IMAGE_PIXELS = 24_000_000;
export const MAX_CROP_PIXELS = 16_000_000;
export const MAX_PNG_BYTES = 5 * 1024 * 1024;
export const MAX_PREVIEW_BYTES = 40 * 1024 * 1024;
export const MAX_PREVIEW_PIXELS = 32_000_000;

export function assertPreviewBudget(bytes: number, pixels: number): void {
  if (bytes > MAX_PREVIEW_BYTES || pixels > MAX_PREVIEW_PIXELS) throw new Error("本批裁图超过内存预算（40MB PNG、3200 万预览像素）。请删除不需要的题目后重试，不会压缩或截断内容。");
}
const REGION_GAP = 12;
const COORDINATES = ["x1", "y1", "x2", "y2"] as const;

export interface ImageSize { width: number; height: number; }
export interface PixelCrop extends ImageSize { x: number; y: number; }
export interface CropLayout extends ImageSize {
  regions: (PixelCrop & { destinationX: number; destinationY: number })[];
}
export interface QuestionIssue { questionIndex: number; regionIndex?: number; message: string; }

export function assertImageSize(size: ImageSize): void {
  if (![size.width, size.height].every(value => Number.isSafeInteger(value) && value > 0 && value <= MAX_IMAGE_SIDE)) {
    throw new Error(`图片尺寸无效或单边超过 ${MAX_IMAGE_SIDE} 像素，请另选原图，不会自动缩小。`);
  }
  if (size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new Error("原图超过 2400 万像素，无法安全解码；请另选图片，不会自动缩小。");
  }
}

export function assertPngSize(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("PNG 编码失败，请重试或更换浏览器。");
  if (bytes > MAX_PNG_BYTES) throw new Error("这道题的 PNG 超过 5MB。请合理拆分区域或另选原图，不会降采样或裁掉内容。");
}

function validBox(box: QuestionSplitBox): boolean {
  return COORDINATES.every(key => Number.isInteger(box[key]) && box[key] >= 0 && box[key] <= 1000)
    && box.x1 < box.x2 && box.y1 < box.y2;
}

export function boxesOverlap(a: QuestionSplitBox, b: QuestionSplitBox): boolean {
  return Math.max(a.x1, b.x1) < Math.min(a.x2, b.x2) && Math.max(a.y1, b.y1) < Math.min(a.y2, b.y2);
}

/** Validates every region, including unselected questions, so conflicts cannot be hidden. */
export function validateQuestions(questions: readonly SplitQuestion[]): QuestionIssue[] {
  if (questions.length > MAX_QUESTIONS) return [{ questionIndex: 0, message: "每张原图最多 30 题，请删除多余题目。" }];
  const invalid = questions.flatMap((question, questionIndex): QuestionIssue[] => {
    if (question.regions.length < 1 || question.regions.length > MAX_REGIONS) {
      return [{ questionIndex, message: "每道题需要 1 至 8 个区域。" }];
    }
    return question.regions.flatMap((box, regionIndex) => validBox(box) ? [] : [{ questionIndex, regionIndex, message: `区域 ${regionIndex + 1} 的坐标须为 0 至 1000 的整数，且左上角小于右下角。` }]);
  });
  const regions = questions.flatMap((question, questionIndex) => question.regions.map((box, regionIndex) => ({ box, questionIndex, regionIndex })));
  const overlaps = regions.flatMap((region, index): QuestionIssue[] => regions.slice(index + 1).flatMap(other => {
    if (!validBox(region.box) || !validBox(other.box) || !boxesOverlap(region.box, other.box)) return [];
    const message = `第 ${region.questionIndex + 1} 题区域 ${region.regionIndex + 1} 与第 ${other.questionIndex + 1} 题区域 ${other.regionIndex + 1} 重叠，请调整或删除误识别项。`;
    return [{ questionIndex: region.questionIndex, regionIndex: region.regionIndex, message }, { questionIndex: other.questionIndex, regionIndex: other.regionIndex, message }];
  }));
  return [...invalid, ...overlaps];
}

export function calculatePixelCrop(size: ImageSize, box: QuestionSplitBox): PixelCrop {
  assertImageSize(size);
  if (!validBox(box)) throw new Error("区域坐标无效：须为 0 至 1000 的整数且左上角小于右下角。");
  // Outward rounding keeps the entire requested region, including boundary pixels.
  const x = Math.floor(box.x1 * size.width / 1000);
  const y = Math.floor(box.y1 * size.height / 1000);
  return { x, y, width: Math.ceil(box.x2 * size.width / 1000) - x, height: Math.ceil(box.y2 * size.height / 1000) - y };
}

export function calculateCropLayout(size: ImageSize, boxes: readonly QuestionSplitBox[]): CropLayout {
  const issues = validateQuestions([{ label: "", regions: [...boxes] }]);
  if (issues.length) throw new Error(issues[0].message);
  const crops = boxes.map(box => calculatePixelCrop(size, box));
  const width = Math.max(...crops.map(crop => crop.width));
  const height = crops.reduce((total, crop) => total + crop.height, 0) + REGION_GAP * (crops.length - 1);
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_CROP_PIXELS) {
    throw new Error("拼接画布超过安全尺寸（单边 16384、1600 万像素），请合理拆分题目；不会缩小或截断内容。");
  }
  return {
    width, height,
    regions: crops.map((crop, index) => ({
      ...crop, destinationX: 0,
      destinationY: crops.slice(0, index).reduce((total, preceding) => total + preceding.height + REGION_GAP, 0),
    })),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Only shape-check here: invalid model coordinates remain editable rather than disappearing. */
export function parseSplitQuestions(value: unknown): SplitQuestion[] {
  if (!record(value) || !Array.isArray(value.questions) || value.questions.length === 0) throw new Error("未识别到题目，可重试识别或手动补题。");
  if (value.questions.length > MAX_QUESTIONS) throw new Error("分题结果超过每图 30 题，请重试识别或手动补题。");
  return value.questions.map((question: unknown) => {
    if (!record(question) || typeof question.label !== "string" || !Array.isArray(question.regions) || question.regions.length < 1 || question.regions.length > MAX_REGIONS) {
      throw new Error("分题结果格式无效：每题需要文字标号及 1 至 8 个区域，请重试或手动补题。");
    }
    const regions = question.regions.map((box: unknown): QuestionSplitBox => {
      if (!record(box) || !COORDINATES.every(key => typeof box[key] === "number" && Number.isFinite(box[key]))) throw new Error("识别区域格式无效，请重试识别或手动补题。");
      return { x1: box.x1 as number, y1: box.y1 as number, x2: box.x2 as number, y2: box.y2 as number };
    });
    return { label: question.label.slice(0, 200), regions };
  });
}

/** Reads bounded raster headers before the browser allocates a decoded image. */
export function inspectRasterSize(bytes: Uint8Array, mime: string): ImageSize {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
  let size: ImageSize | undefined;
  if (mime === "image/png" && bytes.length >= 33
    && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)
    && view.getUint32(8) === 13 && text(12, 4) === "IHDR") {
    size = { width: view.getUint32(16), height: view.getUint32(20) };
  } else if (mime === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 2 > bytes.length) break;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
        size = { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
        break;
      }
      offset += length;
    }
  } else if (mime === "image/webp" && bytes.length >= 30 && text(0, 4) === "RIFF" && text(8, 4) === "WEBP") {
    const chunk = text(12, 4);
    const uint24 = (offset: number) => bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16;
    if (chunk === "VP8X") size = { width: uint24(24) + 1, height: uint24(27) + 1 };
    else if (chunk === "VP8 " && text(23, 3) === "\x9d\x01\x2a") size = { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    else if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      size = { width: (bits & 0x3fff) + 1, height: (bits >>> 14 & 0x3fff) + 1 };
    }
  }
  if (!size) throw new Error("图片格式或头部无效，无法安全解码。请选择完整的 JPEG、PNG 或 WebP 图片。");
  assertImageSize(size);
  return size;
}

export interface CropSource extends ImageSize {
  image: HTMLImageElement;
  close: () => void;
}

/** Accepts local raster data only, never fetches arbitrary URLs. DOM is accessed only on call. */
export async function decodeCropSource(dataUrl: string, signal: AbortSignal): Promise<CropSource> {
  signal.throwIfAborted();
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(dataUrl);
  if (!match || match[2].length > Math.ceil(MAX_PNG_BYTES / 3) * 4) throw new Error("请选择 5MB 以内的本地 JPEG、PNG 或 WebP 图片。");
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0)); }
  catch { throw new Error("图片数据损坏，无法解码，请重新选择图片。"); }
  if (bytes.byteLength > MAX_PNG_BYTES) throw new Error("原图超过 5MB，请重新选择图片。");
  inspectRasterSize(bytes, match[1]);
  const url = URL.createObjectURL(new Blob([bytes], { type: match[1] }));
  const image = new Image();
  const close = () => { image.onload = null; image.onerror = null; image.src = ""; URL.revokeObjectURL(url); };
  return new Promise<CropSource>((resolve, reject) => {
    const abort = () => { close(); reject(new DOMException("已取消", "AbortError")); };
    signal.addEventListener("abort", abort, { once: true });
    image.onload = () => {
      signal.removeEventListener("abort", abort);
      try {
        signal.throwIfAborted();
        const size = { width: image.naturalWidth, height: image.naturalHeight };
        assertImageSize(size);
        resolve({ image, ...size, close });
      } catch (error) { close(); reject(error); }
    };
    image.onerror = () => { signal.removeEventListener("abort", abort); close(); reject(new Error("图片解码失败，请重新选择完整图片。")); };
    image.src = url;
    if (signal.aborted) abort();
  });
}

export async function renderQuestionPng(source: CropSource, boxes: readonly QuestionSplitBox[], signal: AbortSignal): Promise<{ blob: Blob; size: ImageSize }> {
  signal.throwIfAborted();
  const layout = calculateCropLayout(source, boxes);
  const canvas = document.createElement("canvas");
  try {
    canvas.width = layout.width; canvas.height = layout.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法创建安全画布，请更换浏览器或使用较小原图。");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, layout.width, layout.height);
    context.imageSmoothingEnabled = false;
    for (const region of layout.regions) {
      context.drawImage(source.image, region.x, region.y, region.width, region.height, region.destinationX, region.destinationY, region.width, region.height);
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      const abort = () => reject(new DOMException("已取消", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      canvas.toBlob(result => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) { abort(); return; }
        if (result?.type === "image/png") resolve(result);
        else reject(new Error("PNG 编码失败，可能超过浏览器内存限制，请重试或使用较小原图。"));
      }, "image/png");
    });
    signal.throwIfAborted();
    assertPngSize(blob.size);
    return { blob, size: { width: layout.width, height: layout.height } };
  } finally { canvas.width = 0; canvas.height = 0; }
}

export function pngDataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
  assertPngSize(blob.size);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => { reader.abort(); reject(new DOMException("已取消", "AbortError")); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    reader.onload = () => { cleanup(); if (signal.aborted) abort(); else resolve(String(reader.result)); };
    reader.onerror = () => { cleanup(); reject(new Error("读取裁图失败，请重试。")); };
    reader.onabort = () => { cleanup(); reject(new DOMException("已取消", "AbortError")); };
    reader.readAsDataURL(blob);
  });
}
