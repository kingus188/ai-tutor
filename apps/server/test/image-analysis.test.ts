import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { request as httpRequest } from "node:http";
import { serve } from "@hono/node-server";
import { REQUEST_MAX_BYTES, WORKSHEET_REQUEST_MAX_BYTES } from "@ai-tutor/shared";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import {
  analysisRequestSchema,
  parseAnalysisOutput,
  worksheetAdmission,
} from "../src/modules/problem/image-analysis.routes";
import { TEST_STORAGE_ENV } from "./support/database";
const source = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const region = { sourceId: source, x0: 0, y0: 0, x1: 1, y1: 1 };
const question = {
  subject: 2,
  statement: "1+1",
  studentAnswer: null,
  referenceAnswer: "2",
  explanation: "",
  outcome: "unknown",
  evidence: "",
  regions: [region],
};
test("optional composition keeps reading order and overlapping blocks, and rejects invalid indices", () => {
  const revised = { ...question, regions: [region, { ...region, sourceId: other }] };
  const sources = new Set([source, other]);
  const parse = (rows: number[][], q = revised) =>
    parseAnalysisOutput(JSON.stringify({ questions: [{ ...q, composition: { rows } }] }), sources);
  assert.deepEqual(parse([[1, 0]])[0].composition, { rows: [[1, 0]] });
  assert.deepEqual(parse([[1, 0]])[0].regions.map((r) => r.sourceId), [source, other]);
  for (const rows of [[[0, 0]], [[0]], [[0, 2]], [[0], [], [1]]]) assert.throws(() => parse(rows));
  const overlapping = [region, { ...region, x0: 0.01 }];
  const retained = parse([[1, 0]], { ...revised, regions: overlapping })[0];
  assert.deepEqual(retained.regions, overlapping);
  assert.deepEqual(retained.composition, { rows: [[1, 0]] });
});
const key = "k".repeat(32);
const request = {
  grade: 3,
  images: [
    {
      sourceId: source,
      // Synthetic 3×2 PNG; an existing Emenda client declares the original size.
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==",
      width: 100,
      height: 100,
      regions: [region],
    },
  ],
};
function setup(
  output = JSON.stringify({ questions: [question] }),
  finishReason: "stop" | "length" = "stop",
) {
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: output }],
      finishReason: { unified: finishReason, raw: undefined },
      usage: {
        inputTokens: {
          total: 1,
          noCache: 1,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    }),
  });
  const app = createApp({
    model,
    imageAnalysis: {
      key,
      candidates: () => [{ id: "vision", model }],
    },
  });
  return { model, app };
}
test("model receives preview dimensions rather than original dimensions, without changing source IDs or regions", async () => {
  const { app, model } = setup();
  const jpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z";
  const images = [request.images[0], { ...request.images[0], sourceId: other, dataUrl: jpeg, regions: [] }];
  const response = await app.request("/api/v1/problems/analyze-images", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key }, body: JSON.stringify({ images }),
  });
  assert.equal(response.status, 200);
  const user = model.doGenerateCalls[0].prompt.find(m => m.role === 'user')!;
  const metadata = user.content.find(p => p.type === 'text' && p.text.startsWith('{'));
  assert.ok(metadata?.type === 'text');
  assert.deepEqual(JSON.parse(metadata.text).images, images.map(({dataUrl, ...image}) => ({...image, width: 3, height: 2})));
});

test("analysis rejects unreadable headers and over-budget preview dimensions before generation", async () => {
  const { app, model } = setup();
  const png = Buffer.from(request.images[0].dataUrl.split(',')[1], 'base64');
  function header(width: number, height: number) {
    const bytes = Buffer.from(png); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
    return 'data:image/png;base64,' + bytes.toString('base64');
  }
  for (const [dataUrl, status, code] of [
    ['data:image/png;base64,iVBORw0KGgo=', 400, 'INVALID_ANALYSIS_IMAGE'],
    [request.images[0].dataUrl.replace('image/png', 'image/jpeg'), 400, 'INVALID_ANALYSIS_IMAGE'],
    [header(8193, 1), 413, 'ANALYSIS_IMAGE_DIMENSIONS_EXCEEDED'],
    [header(4001, 4000), 413, 'ANALYSIS_IMAGE_DIMENSIONS_EXCEEDED'],
  ] as const) {
    const response = await app.request('/api/v1/problems/analyze-images', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Emenda-Analysis-Key': key },
      body: JSON.stringify({images: [{...request.images[0], dataUrl}]}),
    });
    assert.equal(response.status, status); assert.equal((await response.json()).error.code, code);
  }
  assert.equal(model.doGenerateCalls.length, 0);
});

test("worksheet originals share the model pixel budget and retain source order", async () => {
  const { pagePixelLimit, modelImage } = await import("../src/infra/llm/model-image");
  assert.equal(pagePixelLimit([10, 100, 100], 110, 100), 50);
  const {app, model} = setup();
  const page = {...request.images[0], width:3, height:2};
  const pages = [page, {...page, sourceId:other, regions:[]}];
  const wire = [JSON.stringify({pages:pages.map(() => ({width:3,height:2}))}), ...pages.map(p => JSON.stringify(p))].join("\n");
  const response = await app.request("/api/v1/problems/analyze-images",{method:"POST",headers:{"Content-Type":"application/x-ndjson","X-Emenda-Analysis-Key":key},body:wire});
  assert.equal(response.status,200,await response.text());
  assert.equal(model.doGenerateCalls.length,1);
  const smaller = await modelImage(Buffer.from(pages[0].dataUrl.split(",")[1],"base64"), "image/png", 2);
  assert.ok(smaller.width * smaller.height <= 2);
});

test("rotates EXIF originals before cropping and removes private metadata from model images", async () => {
  const {modelImage}=await import("../src/infra/llm/model-image");
  const original=Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/4QBMRXhpZgAATU0AKgAAAAgAAgEOAAIAAAAeAAAAJgESAAMAAAABAAYAAAAAAABQcml2YXRlIHN5bnRoZXRpYyBkZXNjcmlwdGlvbgD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAUACgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/r6/+CX/ACSHQv8At4/9KJK+QK+v/gl/ySHQv+3j/wBKJKAPQKKKKACiiigD4Ar6/wDgl/ySHQv+3j/0okoooA9AooooAKKKKAP/2Q==","base64");
  const upright=await modelImage(original,"image/jpeg",16000000);
  assert.deepEqual([upright.width,upright.height],[20,40]);
  assert.equal(Buffer.from(upright.data,"base64").includes(Buffer.from("Private synthetic description")),false);
  const detail=await modelImage(original,"image/jpeg",16000000,[0,0,1000,250]);
  assert.deepEqual([detail.width,detail.height],[20,10]);
});

test("chat detail reads come from the source raster and are bounded per answer",async()=>{
  const {prepareChatImages}=await import("../src/infra/llm/chat-images");
  const {modelImage}=await import("../src/infra/llm/model-image");
  const source="iVBORw0KGgoAAAANSUhEUgAAC7gAAAfQAQAAAAB6aS+XAAAC8ElEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4NcAeiUAAdZyeS4AAAAASUVORK5CYII=";
  const photo={type:"file" as const,data:source,mediaType:"image/png"};
  const tool=await prepareChatImages([{role:"user",content:[photo]}],new AbortController().signal);
  assert.ok(tool?.execute);
  assert.notEqual(photo.data,source);
  const read=()=>tool.execute!({photo:1,box:[0,0,500,500]},{toolCallId:"detail",messages:[],context:{}});
  const result=await read() as {data:string,mediaType:string};
  const crop=await modelImage(Buffer.from(result.data,"base64"),result.mediaType,16000000);
  assert.deepEqual([crop.width,crop.height],[1500,1000]);
  await read();
  await assert.rejects(async()=>{await read();},/unavailable/);
});

test("revision accepts Emenda's hash-derived GUIDs and rejects foreign question IDs", async () => {
  const id = "33333333-3333-eeee-eeee-333333333333";
  const current = { ...question, id };
  for (const returned of [id, "44444444-4444-eeee-eeee-444444444444"]) {
    const { app } = setup(
      JSON.stringify({ questions: [{ ...current, id: returned }] }),
    );
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify({
        ...request,
        revision: {
          instruction: "Include the continuation on the original",
          scope: "questions",
          questions: [current],
        },
      }),
    });
    assert.equal(response.status, returned === id ? 200 : 502);
    if (returned === id)
      assert.equal((await response.json()).questions[0].id, id);
  }
  for (const [invalidId, sourceId] of [
    ["not-a-guid", source],
    [id, id],
  ]) {
    assert.equal(
      analysisRequestSchema.safeParse({
        ...request,
        images: [{ ...request.images[0], sourceId, regions: [] }],
        revision: {
          instruction: "Fix",
          scope: "questions",
          questions: [
            { ...current, id: invalidId, regions: [{ ...region, sourceId }] },
          ],
        },
      }).success,
      false,
    );
  }
  assert.equal(
    analysisRequestSchema.safeParse({
      ...request,
      revision: {
        instruction: "Fix",
        scope: "regions",
        questions: [{ ...current, regions: [{ ...region, sourceId: other }] }],
      },
    }).success,
    false,
  );
});
test("revision passes a requested collection of a correct question through; automatic analysis never sets it", async () => {
  const id = "33333333-3333-eeee-eeee-333333333333";
  const correct = {
    ...question,
    id,
    studentAnswer: "2",
    outcome: "correct",
    evidence: "Visible answer 2 matches",
  };
  const collected = { ...correct, includedByRequest: true };
  const post = (app: ReturnType<typeof setup>["app"], body: unknown) =>
    app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(body),
    });
  const revised = setup(JSON.stringify({ questions: [collected] }));
  const response = await post(revised.app, {
    ...request,
    revision: {
      instruction: "第 1 题做对了，我也想收录",
      scope: "all",
      // Context may already carry an earlier collection.
      questions: [collected],
    },
  });
  assert.equal(response.status, 200);
  const [returned] = (await response.json()).questions;
  assert.equal(returned.includedByRequest, true);
  assert.equal(returned.outcome, "correct");
  const prompt = JSON.stringify(revised.model.doGenerateCalls[0].prompt);
  assert.match(
    prompt,
    /includedByRequest true only when revision.instruction explicitly asks/,
  );

  const plain = setup(
    JSON.stringify({ questions: [{ ...correct, id: undefined }] }),
  );
  const kept = await post(plain.app, {
    ...request,
    revision: { instruction: "Fix", scope: "all", questions: [correct] },
  });
  assert.equal("includedByRequest" in (await kept.json()).questions[0], false);

  const { id: _id, ...automatic } = collected;
  const initial = setup(JSON.stringify({ questions: [automatic] }));
  const first = await post(initial.app, request);
  assert.equal(first.status, 200);
  assert.equal("includedByRequest" in (await first.json()).questions[0], false);
  assert.doesNotMatch(
    JSON.stringify(initial.model.doGenerateCalls[0].prompt),
    /includedByRequest/,
  );
  assert.equal(
    analysisRequestSchema.safeParse({
      ...request,
      revision: {
        instruction: "Fix",
        scope: "all",
        questions: [{ ...correct, includedByRequest: "yes" }],
      },
    }).success,
    false,
  );
});
test("requests a full worksheet transcription and intact diagram in initial and revised analysis", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const fullStatement = [
    "如图，在平行四边形 ABCD 中，∠D = 60°。以 B 为圆心、AB 为半径作弧，交 BC 于 E。",
    "分别以 A、E 为圆心，以大于 ½AE 的长为半径作弧，两弧交于 P。",
    "作射线 BP 交 AD 于 F，此时恰有 CF ⊥ AD。",
    "若 AB = 4，则平行四边形 ABCD 的面积是 ______。",
  ].join("\n");
  const regions = [
    { ...region, x1: 0.62, y1: 0.5 },
    { ...region, x0: 0.63, y1: 0.5 },
  ];
  const draft = {
    ...question,
    statement: fullStatement,
    regions,
  };
  const revision = {
    instruction: "Restore the original wording and diagram",
    scope: "questions",
    questions: [{ ...draft, id, questionNumber: "13", dismissed: true, statement: "按图作弧得 E 及角平分线 BF。" }],
  };
  for (const body of [request, { ...request, revision }]) {
    const { app, model } = setup(
      JSON.stringify({ questions: [{ ...draft, id }] }),
    );
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    const result = (await response.json()).questions[0];
    assert.equal("questionNumber" in result, false);
    assert.equal(result.statement, fullStatement);
    assert.deepEqual(result.regions, regions);

    const message = model.doGenerateCalls[0]?.prompt.find(
      (entry) => entry.role === "user",
    );
    const prompt =
      message?.content.find((part) => part.type === "text")?.text ?? "";
    assert.match(prompt, /transcribe the complete printed question/i);
    assert.match(prompt, /do not summarize, paraphrase/i);
    assert.match(prompt, /entire diagram[^.]+labels/i);
    assert.match(prompt, /only for a specific character or passage/i);
    assert.doesNotMatch(prompt, /questionNumber|keep text concise/i);
    if ("revision" in body) {
      assert.match(prompt, /use original images/i);
      assert.doesNotMatch(JSON.stringify(message?.content), /dismissed/);
    }
  }
});

test("fresh worksheet accepts an empty hint and refuses previous questions", async () => {
  const revision = { scope: "worksheet", questions: [], instruction: "" };
  assert.equal(analysisRequestSchema.safeParse({ ...request, revision: { ...revision, questions: [{ ...question, id: other }] } }).success, false);
  const page = { ...request.images[0], width: 3, height: 2 };
  for (const instruction of ["", "Collect the correct answer too"]) {
    const correct = { ...question, outcome: "correct", studentAnswer: "2", evidence: "The visible answer is 2", includedByRequest: true };
    const { app, model } = setup(JSON.stringify({ questions: [correct] }));
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST", headers: { "Content-Type": "application/x-ndjson", "X-Emenda-Analysis-Key": key },
      body: [JSON.stringify({ pages: [{width: 3, height: 2}], revision: { ...revision, instruction } }), JSON.stringify(page)].join("\n"),
    });
    assert.equal(response.status, 200);
    const prompt = JSON.stringify(model.doGenerateCalls[0].prompt);
    const result = (await response.json()).questions[0];
    assert.equal(result.includedByRequest, instruction ? true : undefined);
    assert.match(prompt, /Analyze every page afresh/);
    if (instruction) assert.ok(prompt.includes(instruction));
  }
});

test("accepts image-only analysis and independently preserves each content grade", async () => {
  const { app } = setup(
    JSON.stringify({
      questions: [
        {
          ...question,
          grade: 6,
          outcome: "correct",
          studentAnswer: "2",
          evidence: "Equals 2",
          explanation: undefined,
        },
        {
          ...question,
          grade: 8,
          statement: "x + 2 = 3",
          explanation: undefined,
          evidence: undefined,
        },
        { ...question, grade: null, statement: "Unknown curriculum" },
      ],
    }),
  );
  const response = await app.request("/api/v1/problems/analyze-images", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Emenda-Analysis-Key": key,
    },
    body: JSON.stringify({ images: request.images }),
  });
  assert.equal(response.status, 200);
  const { questions } = await response.json();
  assert.deepEqual(
    questions.map((q: { grade: number | null }) => q.grade),
    [6, 8, null],
  );
  assert.equal(questions[0].explanation, "");
  assert.equal(questions[0].evidence, "Equals 2");
  assert.equal(questions[1].evidence, "");
  for (const grade of [0, 13, 6.5]) {
    assert.throws(() =>
      parseAnalysisOutput(
        JSON.stringify({ questions: [{ ...question, grade }] }),
        new Set([source]),
      ),
    );
  }
});

test("returns 40 questions in order and rejects output-limited valid JSON", async () => {
  const questions = Array.from({ length: 40 }, (_, i) => ({
    ...question,
    statement: `Problem ${i + 1}`,
  }));
  for (const finishReason of ["stop", "length"] as const) {
    const { app } = setup(
      JSON.stringify({
        questions: finishReason === "stop" ? questions : questions.slice(0, 32),
      }),
      finishReason,
    );
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, finishReason === "stop" ? 200 : 502);
    if (finishReason === "stop")
      assert.deepEqual(await response.json(), { model: "vision", questions });
  }
});
test("keeps front/back reading order and unknown without fabricated attempt", () => {
  const regions = [{ ...region, sourceId: other }, region];
  const result = parseAnalysisOutput(
    JSON.stringify({
      questions: [{ ...question, regions }],
    }),
    new Set([source, other]),
  );
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].regions, regions);
  assert.equal(result[0].studentAnswer, null);
  assert.equal(result[0].outcome, "unknown");
});
test("preserves L-shaped question blocks without including a neighboring diagram", async () => {
  const statement = { ...region, x0: 0.05, y0: 0.1, x1: 0.95, y1: 0.3 };
  const diagram = { ...region, x0: 0.05, y0: 0.3, x1: 0.35, y1: 0.8 };
  const neighbor = { ...region, x0: 0.5, y0: 0.4, x1: 0.9, y1: 0.8 };
  const composition = { rows: [[0], [1]] };
  const questions = [
    { ...question, regions: [statement, diagram], composition },
    { ...question, statement: "Neighboring diagram", regions: [neighbor] },
  ];
  const { app } = setup(JSON.stringify({ questions }));
  const response = await app.request("/api/v1/problems/analyze-images", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.questions[0].regions, [statement, diagram]);
  assert.deepEqual(result.questions[0].composition, composition);
  assert.deepEqual(result.questions[1].regions, [neighbor]);
  // The downstream crop must not gain pixels in the gap beside the left diagram.
  assert.equal(result.questions[0].regions.some((r: typeof region) =>
    r.x0 <= 0.7 && r.x1 >= 0.7 && r.y0 <= 0.6 && r.y1 >= 0.6), false);
});

test("preserves overlapping and near-chain blocks in their source reading order", () => {
  const regions = [
    { ...region, x0: 0.1, y0: 0.51, x1: 0.4, y1: 0.6 },
    { ...region, x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.32 },
    { ...region, sourceId: other, x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.3 },
    { ...region, x0: 0.1, y0: 0.31, x1: 0.4, y1: 0.5 },
  ];
  const result = parseAnalysisOutput(
    JSON.stringify({ questions: [{ ...question, regions }] }),
    new Set([source, other]),
  );
  assert.deepEqual(result[0].regions, regions);
});

test("preserves final margins at page edges without expanding into adjacent content", () => {
  const regions = [
    { ...region, x0: 0, y0: 0.4, x1: 0.4, y1: 1 },
    { ...region, x0: 0, y0: 0, x1: 0.4, y1: 0.2 },
  ];
  const result = parseAnalysisOutput(
    JSON.stringify({ questions: [{ ...question, regions }] }),
    new Set([source]),
  );
  assert.deepEqual(result[0].regions, regions);
  assert.equal(result[0].regions.some(r => r.x0 <= 0.405 && r.x1 >= 0.405), false);
});
test("rejects malformed outputs, foreign sources and unsupported confident judgments", () => {
  for (const output of [
    "not JSON",
    JSON.stringify({ questions: [{ ...question, subject: 10 }] }),
    JSON.stringify({ questions: [{ ...question, outcome: "correct" }] }),
    JSON.stringify({
      questions: [{ ...question, regions: [{ ...region, sourceId: other }] }],
    }),
  ])
    assert.throws(() => parseAnalysisOutput(output, new Set([source])));
});
test("failed worksheet requests expose a safe correlated diagnostic", async (t) => {
  const logs = t.mock.method(console, "warn", () => {});
  const marker = "private model text";
  for (const [output, finish, reason, path] of [
    [marker, "stop", "invalid_json", undefined],
    [marker, "length", "incomplete_generation", undefined],
    [
      JSON.stringify({
        questions: [{ ...question, statement: marker, outcome: "correct" }],
      }),
      "stop",
      "invalid_fields",
      ["questions", 0, "studentAnswer"],
    ],
    [
      JSON.stringify({
        questions: [{ ...question, regions: [{ ...region, sourceId: other }] }],
      }),
      "stop",
      "foreign_source",
      ["questions", 0, "regions", 0, "sourceId"],
    ],
  ] as const) {
    const { app } = setup(output, finish);
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      body: JSON.stringify(request),
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
        "X-Request-Id": source,
        "X-Emenda-Job-Id": other,
      },
    });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("X-Request-Id"), source);
    assert.equal(
      response.headers.get("X-Analysis-Error-Code"),
      "INVALID_ANALYSIS_RESPONSE",
    );
    assert.deepEqual((await response.json()).error, {
      code: "INVALID_ANALYSIS_RESPONSE",
      message: "题目分析响应无效",
    });
    const raw = logs.mock.calls.at(-1)!.arguments[0];
    const event = JSON.parse(raw);
    assert.deepEqual(
      [
        event.event,
        event.stage,
        event.reason,
        event.finishReason,
        event.issues?.[0].path,
      ],
      ["worksheet_analysis_failed", "validate", reason, finish, path],
    );
    assert.deepEqual(
      [
        event.jobId,
        event.requestId,
        event.modelId,
        event.pageCount,
        event.outputTokens,
      ],
      [other, source, "vision", 1, 1],
    );
    for (const sensitive of [marker, key, request.images[0].dataUrl])
      assert.ok(!raw.includes(sensitive));
  }
});
test("accepts 30 ordered pages and rejects a distinct 31st page", () => {
  const pages = Array.from({ length: 31 }, (_, index) => ({
    ...request.images[0],
    sourceId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
    regions: [],
  }));
  const accepted = analysisRequestSchema.parse({
    ...request,
    images: pages.slice(0, 30),
  });
  assert.deepEqual(
    accepted.images.map((i) => i.sourceId),
    pages.slice(0, 30).map((i) => i.sourceId),
  );
  assert.equal(
    analysisRequestSchema.safeParse({ ...request, images: pages }).success,
    false,
  );
});
test("validates grade, image count, coordinates and source proposals", () => {
  for (const value of [
    { ...request, grade: 13 },
    { ...request, images: [] },
    { ...request, images: Array(10).fill(request.images[0]) },
    {
      ...request,
      images: [{ ...request.images[0], regions: [{ ...region, x1: 0 }] }],
    },
    {
      ...request,
      images: [
        { ...request.images[0], regions: [{ ...region, sourceId: other }] },
      ],
    },
  ])
    assert.equal(analysisRequestSchema.safeParse(value).success, false);
});
test("validates large base64 images without regex stack overflow and rejects malformed padding", () => {
  const validate = (dataUrl: string) =>
    analysisRequestSchema.safeParse({
      ...request,
      images: [{ ...request.images[0], dataUrl }],
    }).success;
  assert.equal(
    validate("data:image/png;base64," + "AAAA".repeat(1600000)),
    true,
  );
  for (const body of [
    "",
    "A",
    "AAA",
    "A===",
    "AA=",
    "AAA==",
    "AA==AAAA",
    "AAAA\n",
    "!!!!",
  ])
    assert.equal(validate("data:image/png;base64," + body), false);
  for (const body of ["AAAA", "AA==", "AAA="])
    assert.equal(validate("data:image/png;base64," + body), true);
});
test("worksheet JSON accepts exactly 64 MiB and stops reading an oversized stream before parsing it", async () => {
  const { app, model } = setup();
  const headers = { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key };
  const limit = WORKSHEET_REQUEST_MAX_BYTES;
  const body = JSON.stringify(request).padEnd(limit, " "); // ASCII fixture: one byte per character
  const path = "/api/v1/problems/analyze-images";
  const exact = await app.request(path, { method: "POST", headers: { ...headers, "Content-Length": String(limit) }, body });
  assert.equal(exact.status, 200);
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) {
    chunks++;
    if (chunks > 2) throw new Error("read past the byte limit");
    controller.enqueue(new Uint8Array(chunks === 1 ? limit : 1));
  } }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: "half" } = { method: "POST", headers: { ...headers, "Content-Length": "1" }, body: stream, duplex: "half" };
  const over = await app.request(path, init);
  assert.equal(over.status, 413);
  assert.equal((await over.json()).error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(model.doGenerateCalls.length, 1);
});

test("single-image and chat routes retain the 8 MiB budget", async () => {
  const { app, model } = setup();
  for (const route of ["problems/recognize", "problems/solve"]) {
    const response = await app.request("/api/v1/" + route, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: " ".repeat(REQUEST_MAX_BYTES + 1),
    });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error.code, "PAYLOAD_TOO_LARGE");
  }
  assert.equal(model.doGenerateCalls.length, 0);
});

test("chunked worksheet upload receives JSON 413 before the client finishes sending", async (t) => {
  const { app, model } = setup();
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const upload = httpRequest({
    hostname: "127.0.0.1", port: address.port, path: "/api/v1/problems/analyze-images", method: "POST",
    headers: { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key },
  });
  t.after(() => upload.destroy());
  const response = once(upload, "response", { signal: AbortSignal.timeout(10_000) });
  upload.write(Buffer.alloc(WORKSHEET_REQUEST_MAX_BYTES + 1, 32));
  const [incoming] = await response;
  let body = "";
  for await (const chunk of incoming) body += chunk;
  assert.equal(incoming.statusCode, 413);
  assert.equal(JSON.parse(body).error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(model.doGenerateCalls.length, 0);
});

for (const mode of ["count", "bytes"] as const)
test(`worksheet admissions by ${mode} are shared by listeners and released after a failed upload`, async () => {
  const { model } = setup();
  const imageAnalysis = { key, candidates: () => [{ id: "vision", model }], admission: worksheetAdmission(mode === "count" ? 1 : 2) };
  const first = createApp({ model, imageAnalysis });
  const second = createApp({ model, imageAnalysis });
  const headers = { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key };
  const path = "/api/v1/problems/analyze-images";
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      started();
      return new Promise<void>(resolve => { finish = () => { controller.close(); resolve(); }; });
    },
  }, { highWaterMark: 0 });
  const initialHeaders = mode === "bytes" ? { ...headers, "Content-Length": String(WORKSHEET_REQUEST_MAX_BYTES) } : headers;
  const init: RequestInit & { duplex: "half" } = { method: "POST", headers: initialHeaders, body: stream, duplex: "half" };
  const pending = first.request(path, init);
  await reading;
  const valid = { method: "POST", headers, body: JSON.stringify(request) };
  const busy = await second.request(path, valid);
  assert.equal(busy.status, 429);
  assert.ok(busy.headers.get("Retry-After"));
  assert.equal((await busy.json()).error.code, "ANALYSIS_BUSY");
  assert.deepEqual(imageAnalysis.admission.snapshot(), {
    worksheetActive: 1, worksheetReservedBytes: mode === "bytes" ? WORKSHEET_REQUEST_MAX_BYTES : 0,
  });
  assert.equal(model.doGenerateCalls.length, 0);
  finish();
  assert.equal((await pending).status, 400);
  assert.equal((await second.request(path, valid)).status, 200);
  assert.deepEqual(imageAnalysis.admission.snapshot(), { worksheetActive: 0, worksheetReservedBytes: 0 });
});

test("requires service key, rejects browser access and oversized payloads without a model call", async () => {
  const { app, model } = setup();
  for (const [headers, body, status] of [
    [{ "Content-Type": "application/json" }, JSON.stringify(request), 401],
    [
      {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
        Origin: "https://browser.test",
      },
      JSON.stringify(request),
      403,
    ],
    [
      { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key },
      "x".repeat(WORKSHEET_REQUEST_MAX_BYTES + 1),
      413,
    ],
  ] as const)
    assert.equal(
      (
        await app.request("/api/v1/problems/analyze-images", {
          method: "POST",
          headers,
          body,
        })
      ).status,
      status,
    );
  assert.equal(model.doGenerateCalls.length, 0);
});
test("returns validated contract and rejects malformed provider response", async () => {
  for (const [output, status] of [
    [JSON.stringify({ questions: [question] }), 200],
    ["broken", 502],
  ] as const) {
    const { app, model } = setup(output);
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, status);
    assert.equal(model.doGenerateCalls.length, 1);
    assert.deepEqual(model.doGenerateCalls[0].providerOptions?.aiTutor, {
      operation: "worksheet",
      attempt: 1,
      model: "vision",
    });
    if (status === 200)
      assert.deepEqual(await response.json(), {
        model: "vision",
        questions: [question],
      });
  }
});
test("rejects already cancelled requests before model work", async () => {
  const { app, model } = setup();
  const controller = new AbortController();
  controller.abort();
  const response = await app.request(
    new Request("http://localhost/api/v1/problems/analyze-images", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(request),
    }),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "REQUEST_CANCELLED");
  assert.equal(model.doGenerateCalls.length, 0);
});

test("analysis stays unavailable without dedicated configuration or enabled profile", async () => {
  const model = new MockLanguageModelV4();
  for (const imageAnalysis of [
    undefined,
    { key, candidates: () => [] },
  ]) {
    const app = createApp({ model, imageAnalysis });
    const response = await app.request("/api/v1/problems/analyze-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Emenda-Analysis-Key": key,
      },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 503);
  }
  assert.equal(model.doGenerateCalls.length, 0);
});

test("analysis respects per-minute limit before a second model call", async () => {
  const { model } = setup();
  const app = createApp({
    model,
    rateLimit: { requestsPerMinute: 1, trustProxy: false },
    imageAnalysis: {
      key,
      candidates: () => [{ id: "vision", model }],
    },
  });
  const first = await app.request("/api/v1/problems/analyze-images", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Emenda-Analysis-Key": key,
    },
    body: JSON.stringify(request),
  });
  assert.equal(first.status, 200);
  assert.equal(model.doGenerateCalls.length, 1);
  const second = await app.request("/api/v1/problems/analyze-images", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Emenda-Analysis-Key": key,
    },
    body: JSON.stringify(request),
  });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error.code, "RATE_LIMITED");
  assert.equal(model.doGenerateCalls.length, 1);
});

test(
  "propagates cancellation during generation without retrying",
  { timeout: 2000 },
  async () => {
    let notifyStarted!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      notifyStarted = resolve;
    });
    const model = new MockLanguageModelV4({
      doGenerate: async ({ abortSignal }) => {
        assert.ok(abortSignal);
        notifyStarted(abortSignal);
        return new Promise((_resolve, reject) => {
          abortSignal.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          );
        });
      },
    });
    const app = createApp({
      model,
      imageAnalysis: {
        key,
        candidates: () => [{ id: "vision", model }],
      },
    });
    const controller = new AbortController();
    const response = app.request(
      new Request("http://localhost/api/v1/problems/analyze-images", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Emenda-Analysis-Key": key,
        },
        body: JSON.stringify(request),
      }),
    );
    const signal = await started;
    controller.abort();
    assert.equal(
      (await (await response).json()).error.code,
      "REQUEST_CANCELLED",
    );
    assert.equal(signal.aborted, true);
    assert.equal(model.doGenerateCalls.length, 1);
  },
);

test("does not retry failed analysis or expose provider diagnostics", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("synthetic-private-diagnostic");
    },
  });
  const app = createApp({
    model,
    imageAnalysis: {
      key,
      candidates: () => [{ id: "vision", model }],
    },
  });
  const response = await app.request("/api/v1/problems/analyze-images", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Emenda-Analysis-Key": key,
    },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 502);
  assert.equal(
    (await response.json()).error.code,
    "ANALYSIS_PROVIDER_UNAVAILABLE",
  );
  assert.equal(model.doGenerateCalls.length, 1);
});

test("configuration validates the independent key and configured model profile", () => {
  const base = {
    LLM_API_KEY: "synthetic-provider-key",
    ...TEST_STORAGE_ENV,
    EMENDA_ANALYSIS_KEY: key,
  };
  const modelId = loadConfig(base).LLM_MODEL_PROFILES[0].id;
  assert.equal(
    loadConfig({ ...base, QUESTION_INTAKE_MODEL: modelId })
      .QUESTION_INTAKE_MODEL,
    modelId,
  );
  assert.throws(() =>
    loadConfig({ ...base, QUESTION_INTAKE_MODEL: "missing-profile" }),
  );
  for (const invalid of ["", "short", "k".repeat(257)])
    assert.throws(() => loadConfig({ ...base, EMENDA_ANALYSIS_KEY: invalid }));
});

test("worksheet fallback preserves pages and correlation; validation, cancellation and permanent errors stop", async (t) => {
  const logs = t.mock.method(console, "warn", () => {});
  for (const mode of ["quota", "invalid", "cancel", "deadline", "bad-input"] as const) {
    const controller = new AbortController();
    const { model: backup } = setup();
    const { model: malformed } = setup("invalid");
    const primary = mode === "invalid" ? malformed : new MockLanguageModelV4({ doGenerate: async ({ abortSignal }) => {
      if (mode === "cancel") controller.abort();
      // Simulate pending provider I/O, which keeps Node alive while the deadline runs.
      if (mode === "deadline") await delay(2000, undefined, { signal: abortSignal });
      throw new APICallError({ message: "test", url: "https://example.invalid", requestBodyValues: {}, statusCode: mode === "bad-input" ? 400 : 429 });
    } });
    const app = createApp({ model: primary, imageAnalysis: {
      key, timeoutMs: mode === "deadline" ? 80 : 10000,
      candidates: () => [{ id: "primary", model: primary, reasoningEffort: "high" }, { id: "backup", model: backup, reasoningEffort: "low" }],
    } });
    const res = await app.request(new Request("http://localhost/api/v1/problems/analyze-images", {
      method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json", "X-Emenda-Analysis-Key": key, "X-Emenda-Job-Id": other },
      body: JSON.stringify(request),
    }));
    if (mode === "quota") {
      assert.equal(res.status, 200);
      assert.equal((await res.json()).model, "backup");
      assert.equal(backup.doGenerateCalls[0].providerOptions?.aiTutor.attempt, 2);
      assert.equal(primary.doGenerateCalls[0].providerOptions?.llm.reasoningEffort, "high");
      assert.equal(backup.doGenerateCalls[0].providerOptions?.llm.reasoningEffort, "low");
      assert.deepEqual(backup.doGenerateCalls[0].prompt, primary.doGenerateCalls[0].prompt);
      const event = JSON.parse(logs.mock.calls.at(-1)!.arguments[0]);
      assert.deepEqual([event.event, event.requestId, event.jobId, event.reason], ["worksheet_model_fallback", res.headers.get("X-Request-Id"), other, "http_429"]);
    } else {
      assert.equal(res.status, mode === "cancel" ? 400 : 502);
      assert.equal(backup.doGenerateCalls.length, 0);
    }
  }
});
