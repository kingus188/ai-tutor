import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessment,
  practiceGuard,
  practiceRoutes,
} from "../src/modules/problem/repractice.routes";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";

test("untrusted requests never reach grading", async () => {
  const app = new Hono()
    .use("*", practiceGuard)
    .post("/", (c) => c.text("bad"));
  assert.equal((await app.request("/", { method: "POST" })).status, 401);
});
test("assessment requires coverage and valid crop coordinates", () => {
  const data = {
    answer: "x",
    solution: "work",
    cause: "",
    parts: [{ label: "1", response: "", verdict: "uncertain" }],
    crops: [],
  };
  assert.ok(assessment.safeParse(data).success);
  assert.ok(!assessment.safeParse({ ...data, parts: [] }).success);
  assert.ok(
    !assessment.safeParse({
      ...data,
      crops: [{ page: 1, x: 0.8, y: 0, w: 0.5, h: 0.1 }],
    }).success,
  );
});

test("solve before comparing prior errors and preserve fixed work on reanalysis", async () => {
  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
  const prompts: string[] = [];
  const solution = { answer: "4", solution: "2+2=4", cause: "addition" };
  const parts = [{ label: "a", response: "3", verdict: "wrong" }];
  const results = [
    { ...solution, parts, crops: [] },
    { trend: "first" },
    { trend: "recurring" },
    solution,
    { trend: "improved" },
  ];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return {
        content: [{ type: "text", text: JSON.stringify(results.shift()) }],
        finishReason: { unified: "stop", raw: undefined },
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
      };
    },
  });
  const api = practiceRoutes(model);
  const body = {
    runId: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    number: 1,
    version: 4,
    pages: [{ page: 1, paper: image, photo: image }],
    history: Array.from({ length: 25 }, (_, n) => "prior-error-" + n),
    fixed: null,
  };
  const post = (value: unknown) =>
    api.request("/assess", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
  const response = await post(body);
  assert.equal(response.status, 200);
  const analysis = (await response.json()) as Record<string, unknown>;
  assert.equal(analysis.trend, "recurring");
  assert.deepEqual(analysis.parts, parts);
  assert.doesNotMatch(prompts[0]!, /prior-error/);
  assert.match(prompts[1]!, /prior-error-23/);
  assert.match(prompts[2]!, /prior-error-24/);
  const proposal = await post({
    ...body,
    fixed: parts,
    history: ["prior-error"],
  });
  const data = (await proposal.json()) as Record<string, unknown>;
  assert.equal(data.trend, "improved");
  assert.equal("parts" in data, false);
  assert.equal("crops" in data, false);
  assert.match(prompts[3]!, /wrong/);
});
