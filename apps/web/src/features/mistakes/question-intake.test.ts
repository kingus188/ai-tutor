import assert from "node:assert/strict";
import { test } from "node:test";
import type { LearningUpload, MistakeItem } from "@ai-tutor/shared";
import { findQuestionUpload, intakeQuestionCrops, type QuestionIntakeEntry } from "./question-intake";

const record = (id: string) => ({ id }) as MistakeItem;

test("recovery and analysis receive the expected crop when resuming a saved upload", async () => {
  const calls: unknown[] = [];
  await intakeQuestionCrops([{ image: "expected-crop", uploadId: "saved", completed: false }], {
    upload: async () => { throw new Error("must not reupload"); },
    existing: async (...args) => { calls.push(args); return []; },
    analyze: async (...args) => { calls.push(args); return [record("current")]; },
    onProgress: () => {},
  });
  assert.deepEqual(calls, [["saved", "expected-crop"], ["saved", "expected-crop"]]);
});

test("each crop is uploaded and analyzed independently, without mutating the input", async () => {
  const entries = ["first", "second"].map((image) => ({ image, completed: false }));
  const uploaded: string[] = [], analyzed: string[] = [];
  const progress: QuestionIntakeEntry[][] = [];
  const items = await intakeQuestionCrops(entries, {
    upload: async (image) => { uploaded.push(image); return `upload-${image}`; },
    existing: async () => { throw new Error("new uploads do not require recovery"); },
    analyze: async (id) => { analyzed.push(id); return [record(id)]; },
    onProgress: (queue) => progress.push(queue),
  });
  assert.deepEqual(uploaded, ["first", "second"]);
  assert.deepEqual(analyzed, ["upload-first", "upload-second"]);
  assert.equal(items.length, 2);
  assert.equal(progress.at(-1)!.every((entry) => entry.completed), true);
  assert.deepEqual(entries, [{ image: "first", completed: false }, { image: "second", completed: false }]);
  assert.equal(progress[0]![0]!.completed, false, "progress snapshots must not change later");
});

test("partial failure retains upload ids and retries only unfinished questions", async () => {
  let current: QuestionIntakeEntry[] = ["one", "two", "three"].map((image) => ({ image, completed: false }));
  const uploaded: string[] = [], analyzed: string[] = [];
  const deps = {
    upload: async (image: string) => { uploaded.push(image); return image; },
    existing: async () => [] as MistakeItem[],
    analyze: async (id: string) => { analyzed.push(id); if (id === "two") throw new Error("模型暂时不可用"); return [record(id)]; },
    onProgress: (queue: QuestionIntakeEntry[]) => { current = queue; },
  };
  await assert.rejects(intakeQuestionCrops(current, deps), /已完成 1\/3 道题.*模型暂时不可用/);
  assert.deepEqual(uploaded, ["one", "two"]);
  assert.equal(current[1]!.uploadId, "two");
  await intakeQuestionCrops(current, { ...deps, analyze: async (id) => { analyzed.push(id); return [record(id)]; } });
  assert.deepEqual(uploaded, ["one", "two", "three"]);
  assert.deepEqual(analyzed, ["one", "two", "two", "three"]);
  assert.ok(current.every((entry) => entry.completed));
});

test("a lost analysis response is recovered without a second analysis call", async () => {
  let uploaded = false, analyzed = false;
  const result = await intakeQuestionCrops([{ image: "one", uploadId: "saved", completed: false }], {
    upload: async () => { uploaded = true; return "wrong"; },
    existing: async (id) => [record(id)],
    analyze: async () => { analyzed = true; return []; },
    onProgress: () => {},
  });
  assert.equal(result[0]!.id, "saved");
  assert.equal(uploaded, false);
  assert.equal(analyzed, false);
});

test("empty analysis does not silently mark a question completed", async () => {
  let current: QuestionIntakeEntry[] = [];
  await assert.rejects(intakeQuestionCrops([{ image: "one", completed: false }], {
    upload: async () => "saved",
    existing: async () => [],
    analyze: async () => [],
    onProgress: (queue) => { current = queue; },
  }), /此题尚未生成有效的错题记录/);
  assert.equal(current[0]!.completed, false);
  assert.equal(current[0]!.uploadId, "saved");
});

test("a committed upload with a lost response is recovered before continuing the remaining crops", async () => {
  const analyzed: string[] = [], uploaded: string[] = [];
  let current: QuestionIntakeEntry[] = [];
  const result = await intakeQuestionCrops(["one", "two"].map(image => ({ image, completed: false })), {
    upload: async image => { uploaded.push(image); if (image === "one") throw new Error("response lost"); return "second"; },
    recoverUpload: async image => image === "one" ? "saved" : undefined,
    existing: async id => id === "saved" ? [record(id)] : [],
    analyze: async id => { analyzed.push(id); return [record(id)]; },
    onProgress: queue => { current = queue; },
  });
  assert.deepEqual(uploaded, ["one", "two"]);
  assert.deepEqual(analyzed, ["second"], "a recovered upload may already have completed analysis");
  assert.deepEqual(result.map(item => item.id), ["saved", "second"]);
  assert.equal(current[0]!.uploadId, "saved");
  assert.ok(current.every(entry => entry.completed));
});

test("unmatched upload failure is not treated as successful recovery", async () => {
  let analyzed = false;
  await assert.rejects(intakeQuestionCrops([{ image: "one", completed: false }], {
    upload: async () => { throw new Error("此学生已经上传过相同图片"); },
    recoverUpload: async () => undefined,
    existing: async () => [],
    analyze: async () => { analyzed = true; return []; },
    onProgress: () => {},
  }), /此学生已经上传过相同图片/);
  assert.equal(analyzed, false);
});

test("recovery matches exactly one single-image mistake upload in the same student and subject", () => {
  const upload = { id: "matching", studentId: "s1", subject: "math", classification: "mistake", images: [{ dataUrl: "crop" }] } as LearningUpload;
  const scope = { studentId: "s1", subject: "math" };
  const unrelated = [
    { ...upload, studentId: "s2" }, { ...upload, subject: "english" },
    { ...upload, classification: "homework" as const },
    { ...upload, images: [{ ...upload.images[0]!, dataUrl: "different" }] },
    { ...upload, images: [...upload.images, ...upload.images] },
  ];
  assert.equal(findQuestionUpload(unrelated, scope, "crop"), undefined);
  assert.equal(findQuestionUpload([...unrelated, upload], scope, "crop"), "matching");
  assert.throws(() => findQuestionUpload([upload, { ...upload, id: "ambiguous" }], scope, "crop"), /无法唯一恢复/);
});
