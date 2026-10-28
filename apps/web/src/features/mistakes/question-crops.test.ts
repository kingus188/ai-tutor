import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_PIXELS,
  assertPreviewBudget,
  renderQuestionPng,
  decodeCropSource,
  MAX_CROP_PIXELS,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  MAX_PNG_BYTES,
  assertImageSize,
  assertPngSize,
  boxesOverlap,
  calculateCropLayout,
  calculatePixelCrop,
  inspectRasterSize,
  parseSplitQuestions,
  validateQuestions,
} from "./question-crops";

const first = { x1: 100, y1: 200, x2: 700, y2: 400 };
const second = { x1: 700, y1: 600, x2: 1000, y2: 900 };

test("converts normalized coordinates to original pixels, rounding outward without losing content", () => {
  assert.deepEqual(calculatePixelCrop({ width: 1001, height: 2003 }, first), {
    x: 100, y: 400, width: 601, height: 402,
  });
  assert.deepEqual(calculatePixelCrop({ width: 1001, height: 2003 }, { x1: 0, y1: 0, x2: 1000, y2: 1000 }), {
    x: 0, y: 0, width: 1001, height: 2003,
  });
  assert.deepEqual(calculatePixelCrop({ width: 2, height: 2 }, { x1: 1, y1: 1, x2: 2, y2: 2 }), {
    x: 0, y: 0, width: 1, height: 1,
  });
});

test("stacks separate regions in supplied order at 1:1 resolution, not their bounding union", () => {
  const layout = calculateCropLayout({ width: 1000, height: 1000 }, [second, first]);
  assert.equal(layout.width, 600);
  assert.equal(layout.height, 512);
  assert.deepEqual(layout.regions, [
    { x: 700, y: 600, width: 300, height: 300, destinationX: 0, destinationY: 0 },
    { x: 100, y: 200, width: 600, height: 200, destinationX: 0, destinationY: 312 },
  ]);
});

test("rejects fractional, reversed, empty and out-of-range boxes rather than clamping them", () => {
  for (const box of [
    { ...first, x1: -1 }, { ...first, x2: 1001 }, { ...first, y1: 1.5 },
    { ...first, y1: Number.NaN }, { ...first, x2: Number.POSITIVE_INFINITY },
    { ...first, x1: first.x2 }, { ...first, y2: first.y1 - 1 },
  ]) {
    assert.throws(() => calculatePixelCrop({ width: 1000, height: 1000 }, box), /坐标|区域/);
    assert.ok(validateQuestions([{ label: "题", regions: [box] }]).length > 0);
  }
});

test("allows touching edges but rejects positive-area overlap within and across questions", () => {
  assert.equal(boxesOverlap(first, second), false);
  assert.equal(boxesOverlap(first, { ...first, x1: 700, x2: 800 }), false);
  assert.equal(boxesOverlap(first, { ...first, x1: 699 }), true);
  assert.deepEqual(validateQuestions([{ label: "题", regions: [first, second] }]), []);
  const overlap = { x1: 200, y1: 250, x2: 400, y2: 350 };
  assert.match(validateQuestions([{ label: "题", regions: [first, overlap] }])[0].message, /重叠/);
  const issues = validateQuestions([{ label: "一", regions: [first] }, { label: "二", regions: [overlap] }]);
  assert.deepEqual(new Set(issues.map(issue => issue.questionIndex)), new Set([0, 1]));
  assert.throws(() => calculateCropLayout({ width: 1000, height: 1000 }, [first, overlap]), /重叠/);
});

test("enforces thirty questions and eight regions without silently discarding results", () => {
  assert.match(validateQuestions(Array.from({ length: 31 }, () => ({ label: "题", regions: [first] })))[0].message, /30/);
  assert.match(validateQuestions([{ label: "题", regions: [] }])[0].message, /1.*8/);
  assert.match(validateQuestions([{ label: "题", regions: Array.from({ length: 9 }, () => first) }])[0].message, /1.*8/);
  assert.throws(() => calculateCropLayout({ width: 1000, height: 1000 }, []), /1.*8/);
  assert.throws(() => calculateCropLayout({ width: 1000, height: 1000 }, Array.from({ length: 9 }, () => first)), /1.*8/);
});

test("bounds image dimensions, decoded pixels, output canvas and PNG bytes without resizing", () => {
  assert.doesNotThrow(() => assertImageSize({ width: 4000, height: 6000 }));
  assertImageSize({ width: MAX_IMAGE_SIDE, height: 1 });
  for (const size of [{ width: 0, height: 1 }, { width: 1.5, height: 1 }, { width: NaN, height: 1 }, { width: MAX_IMAGE_SIDE + 1, height: 1 }, { width: 6000, height: Math.floor(MAX_IMAGE_PIXELS / 6000) + 1 }]) {
    assert.throws(() => assertImageSize(size), /尺寸|像素/);
  }
  assert.throws(() => calculateCropLayout({ width: 4000, height: 6000 }, [{ x1: 0, y1: 0, x2: 1000, y2: 1000 }]), /画布|像素/);
  assert.throws(() => calculateCropLayout({ width: 1, height: MAX_IMAGE_SIDE }, [{ x1: 0, y1: 0, x2: 1000, y2: 500 }, { x1: 0, y1: 500, x2: 1000, y2: 1000 }]), /画布|尺寸/);
  assert.ok(MAX_CROP_PIXELS < MAX_IMAGE_PIXELS);
  assert.doesNotThrow(() => assertPngSize(MAX_PNG_BYTES));
  assert.throws(() => assertPngSize(MAX_PNG_BYTES + 1), /5MB/);
  assert.throws(() => assertPngSize(0), /PNG/);
});

test("validates untrusted split responses while retaining repairable invalid coordinates", () => {
  assert.deepEqual(parseSplitQuestions({ questions: [{ label: "第1题", regions: [first, second] }] }), [{ label: "第1题", regions: [first, second] }]);
  assert.deepEqual(parseSplitQuestions({ questions: [{ label: "题", regions: [{ ...first, x1: -2 }] }] })[0].regions[0].x1, -2);
  for (const value of [null, {}, { questions: [] }, { questions: "bad" }, { questions: [{ label: "题", regions: [] }] }, { questions: [{ label: 1, regions: [first] }] }, { questions: [{ label: "题", regions: [{}] }] }, { questions: [{ label: "题", regions: [{ ...first, x1: "1" }] }] }, { questions: Array.from({ length: 31 }, () => ({ label: "题", regions: [first] })) }]) {
    assert.throws(() => parseSplitQuestions(value), /分题|识别|区域|30/);
  }
});

function png(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width); view.setUint32(20, height);
  return bytes;
}

test("reads PNG header dimensions before asking a browser to decode", () => {
  assert.deepEqual(inspectRasterSize(png(1200, 1800), "image/png"), { width: 1200, height: 1800 });
  assert.throws(() => inspectRasterSize(png(20000, 10000), "image/png"), /尺寸|像素/);
  assert.throws(() => inspectRasterSize(png(1200, 1800).slice(0, 20), "image/png"), /图片|解码/);
  const corrupt = png(10, 10); corrupt[0] = 0;
  assert.throws(() => inspectRasterSize(corrupt, "image/png"), /图片|解码/);
});

test("reads JPEG SOF dimensions and rejects missing or truncated headers", () => {
  const bytes = new Uint8Array([255, 216, 255, 224, 0, 4, 0, 0, 255, 192, 0, 17, 8, 7, 8, 4, 176, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0]);
  assert.deepEqual(inspectRasterSize(bytes, "image/jpeg"), { width: 1200, height: 1800 });
  assert.throws(() => inspectRasterSize(bytes.slice(0, 15), "image/jpeg"), /图片|解码/);
  assert.throws(() => inspectRasterSize(new Uint8Array([255, 216, 255, 217]), "image/jpeg"), /图片|解码/);
});

function webp(chunk: "VP8X" | "VP8 " | "VP8L") {
  const bytes = new Uint8Array(40);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, 32, true);
  bytes.set(new TextEncoder().encode(`WEBP${chunk}`), 8);
  new DataView(bytes.buffer).setUint32(16, 20, true);
  return bytes;
}

test("bounds total preview bytes and decoded pixels before retaining another preview", () => {
  assert.doesNotThrow(() => assertPreviewBudget(MAX_PREVIEW_BYTES, MAX_PREVIEW_PIXELS));
  assert.throws(() => assertPreviewBudget(MAX_PREVIEW_BYTES + 1, 1), /内存/);
  assert.throws(() => assertPreviewBudget(1, MAX_PREVIEW_PIXELS + 1), /内存/);
});

function installGlobal(name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  return () => { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); };
}

test("draws each region at 1:1 on white background and releases the canvas", async () => {
  const draws: unknown[][] = [];
  const fills: unknown[][] = [];
  const context = { fillStyle: "", imageSmoothingEnabled: true, fillRect: (...args: unknown[]) => fills.push(args), drawImage: (...args: unknown[]) => draws.push(args) };
  const canvas = { width: 0, height: 0, getContext: () => context, toBlob: (callback: BlobCallback, mime: string) => { assert.equal(mime, "image/png"); callback(new Blob(["png"], { type: "image/png" })); } };
  const restore = installGlobal("document", { createElement: (tag: string) => { assert.equal(tag, "canvas"); return canvas; } });
  const image = {} as HTMLImageElement;
  try {
    const output = await renderQuestionPng({ image, width: 1000, height: 1000, close() {} }, [second, first], new AbortController().signal);
    assert.deepEqual(output.size, { width: 600, height: 512 });
    assert.equal(context.fillStyle, "#ffffff");
    assert.equal(context.imageSmoothingEnabled, false);
    assert.deepEqual(fills, [[0, 0, 600, 512]]);
    assert.deepEqual(draws, [[image, 700, 600, 300, 300, 0, 0, 300, 300], [image, 100, 200, 600, 200, 0, 312, 600, 200]]);
    assert.equal(canvas.width, 0); assert.equal(canvas.height, 0);
  } finally { restore(); }
});

test("handles unavailable canvas, null encodings, oversize PNG and cancellation", async () => {
  const source = { image: {} as HTMLImageElement, width: 1000, height: 1000, close() {} };
  const context = { fillRect() {}, drawImage() {} };
  const canvas = { width: 0, height: 0, getContext: (): unknown => context, toBlob: (callback: BlobCallback) => callback(null) };
  const restore = installGlobal("document", { createElement: () => canvas });
  try {
    await assert.rejects(renderQuestionPng(source, [first], new AbortController().signal), /PNG/);
    canvas.getContext = () => null;
    await assert.rejects(renderQuestionPng(source, [first], new AbortController().signal), /画布/);
    canvas.getContext = () => context;
    canvas.toBlob = callback => callback(new Blob([new Uint8Array(MAX_PNG_BYTES + 1)], { type: "image/png" }));
    await assert.rejects(renderQuestionPng(source, [first], new AbortController().signal), /5MB/);
    let finish: BlobCallback | undefined;
    canvas.toBlob = callback => { finish = callback; };
    const controller = new AbortController();
    const pending = renderQuestionPng(source, [first], controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(canvas.width, 0); assert.equal(canvas.height, 0);
    finish?.(new Blob(["late png"], { type: "image/png" }));
    await assert.rejects(renderQuestionPng(source, [first], controller.signal), { name: "AbortError" });
  } finally { restore(); }
});

test("rejects remote, corrupt and oversized raster sources before allocating DOM images", async () => {
  let allocations = 0;
  const restore = installGlobal("Image", class { constructor() { allocations++; } });
  const dataUrl = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
  try {
    for (const url of ["https://example.com/image.png", "blob:other", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,%%%", dataUrl(png(24000, 10000))]) {
      await assert.rejects(decodeCropSource(url, new AbortController().signal), /图片|原图/);
    }
    assert.equal(allocations, 0);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(decodeCropSource(dataUrl(png(10, 10)), controller.signal), { name: "AbortError" });
  } finally { restore(); }
});

test("reads all three WebP size headers and refuses unsupported/invalid raster data", () => {
  const extended = webp("VP8X");
  extended.set([0xAF, 4, 0], 24); extended.set([7, 7, 0], 27);
  assert.deepEqual(inspectRasterSize(extended, "image/webp"), { width: 1200, height: 1800 });
  const lossy = webp("VP8 ");
  lossy.set([0x9d, 1, 0x2a, 0xb0, 4, 8, 7], 23);
  assert.deepEqual(inspectRasterSize(lossy, "image/webp"), { width: 1200, height: 1800 });
  const lossless = webp("VP8L");
  lossless[20] = 0x2f;
  new DataView(lossless.buffer).setUint32(21, 1199 | (1799 << 14), true);
  assert.deepEqual(inspectRasterSize(lossless, "image/webp"), { width: 1200, height: 1800 });
  assert.throws(() => inspectRasterSize(new Uint8Array(), "image/webp"), /图片|解码/);
  assert.throws(() => inspectRasterSize(extended, "image/svg+xml"), /图片|格式/);
});
