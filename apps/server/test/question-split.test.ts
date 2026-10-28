import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AuthUser, SplitQuestionsResponse } from "@ai-tutor/shared";
import { APICallError, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { AppError, handleError } from "../src/http/errors";
import { llmUsageLimit } from "../src/infra/llm/usage-limit";
import { createAuthService } from "../src/modules/auth/auth.service";
import { createLearningContext } from "../src/modules/learning/learning.context";
import { createMistakeRoutes } from "../src/modules/mistakes/mistakes.routes";

const IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
const QUESTIONS: SplitQuestionsResponse = {
  questions: [
    {
      label: "1",
      regions: [
        { x1: 20, y1: 30, x2: 430, y2: 180 },
        { x1: 20, y1: 650, x2: 430, y2: 950 },
      ],
    },
    { label: "2", regions: [{ x1: 520, y1: 30, x2: 980, y2: 320 }] },
  ],
};
const BODY = { studentId: "s", subject: "math", image: IMAGE };
const USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
type GenerateCall = MockLanguageModelV4["doGenerateCalls"][number];

// Real 2x3 images encoded by Pillow, not signature-only stubs.
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==",
  "base64",
);
const PROGRESSIVE_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAG/B//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEABj8Cf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8hf//aAAwDAQACAAMAAAAQ8//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Qf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Qf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Qf//Z",
  "base64",
);
const LOSSY_WEBP = Buffer.from(
  "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAMAAUAmJaQAA3AA/vz0AAA=",
  "base64",
);
const LOSSLESS_WEBP = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAYAAAAfQ//73v/+BiOh/AAA=",
  "base64",
);
const imageUrl = (mime: string, bytes: Buffer) =>
  `data:image/${mime};base64,${bytes.toString("base64")}`;
function pngSize(width: number, height: number) {
  const bytes = Buffer.from(IMAGE.split(",")[1], "base64");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
function jpegSize(width: number, height: number) {
  const bytes = Buffer.from(JPEG);
  const offset = bytes.indexOf(Buffer.from([255, 192]));
  bytes.writeUInt16BE(height, offset + 5);
  bytes.writeUInt16BE(width, offset + 7);
  return bytes;
}
function webpSize(width: number, height: number, lossless = false) {
  const bytes = Buffer.from(lossless ? LOSSLESS_WEBP : LOSSY_WEBP);
  if (lossless) bytes.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  else {
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
  }
  return bytes;
}
function extendedWebp(width: number, height: number) {
  const extended = Buffer.alloc(18);
  extended.write("VP8X");
  extended.writeUInt32LE(10, 4);
  extended.writeUIntLE(width - 1, 12, 3);
  extended.writeUIntLE(height - 1, 15, 3);
  const bytes = Buffer.concat([
    LOSSY_WEBP.subarray(0, 12),
    extended,
    LOSSY_WEBP.subarray(12),
  ]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

function setup(
  t: TestContext,
  options: {
    output?: string;
    dailyCalls?: number;
    generate?: (call: GenerateCall) => Promise<string>;
  } = {},
) {
  const auth = createAuthService({
    databasePath: ":memory:",
    jwtSecret: "x".repeat(40),
    adminUsername: "split-admin",
    adminPassword: "Split-test-only-542",
  });
  const context = createLearningContext({ databasePath: ":memory:", auth });
  context.db
    .exec(`INSERT INTO learning_students VALUES ('s','学生','7','["math","english"]',1),('other','其他学生','7','["math"]',1);
    INSERT INTO learning_staff VALUES ('teacher','teacher','["math"]');
    INSERT INTO learning_staff_students VALUES ('teacher','s');
    INSERT INTO learning_student_accounts VALUES ('s','learner',1);`);
  const authenticatedActor = context.actor;
  let actor: AuthUser | undefined = {
    id: "teacher",
    roles: [],
  } as unknown as AuthUser;
  context.actor = (c) => actor ?? authenticatedActor(c);
  const model = new MockLanguageModelV4({
    doGenerate: async (call) => ({
      content: [
        {
          type: "text",
          text: options.generate
            ? await options.generate(call)
            : (options.output ?? JSON.stringify(QUESTIONS)),
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
  });
  const guardedModel =
    options.dailyCalls === undefined
      ? model
      : wrapLanguageModel({
          model,
          middleware: llmUsageLimit({
            db: context.db,
            dailyCalls: options.dailyCalls,
            maxOutputTokens: 4096,
          }),
        });
  const app = new Hono()
    .onError(handleError)
    .route(
      "/api/v1/mistakes",
      createMistakeRoutes(context, { model: guardedModel }),
    );
  context.db
    .prepare(
      "INSERT INTO learning_uploads (id,student_id,subject,classification,status,images,created_at,revision) VALUES ('existing-upload','s','math','mistake','review',?,1,'revision-1')",
    )
    .run(
      JSON.stringify([
        { id: "image", dataUrl: IMAGE, fingerprint: "immutable" },
      ]),
    );
  context.db
    .prepare(
      "INSERT INTO learning_source_snapshots (id,upload_id,student_id,revision,subject,images,created_at,purpose) VALUES ('existing-source','existing-upload','s','revision-1','math',?,1,'mistake')",
    )
    .run(
      JSON.stringify([
        { id: "image", dataUrl: IMAGE, fingerprint: "immutable" },
      ]),
    );
  context.db.exec(
    `INSERT INTO learning_mistakes VALUES ('existing-mistake','s','existing-upload','existing-source','math','7','已有题目','答案','根因','[]','[{"imageId":"image"}]','pending',NULL,NULL,1,1,1);`,
  );
  const tables = [
    "learning_uploads",
    "learning_upload_fingerprints",
    "learning_source_snapshots",
    "learning_mistakes",
    "learning_mistake_practices",
    "learning_mistake_logs",
    "learning_mistake_analyses",
  ];
  const persisted = () =>
    tables.map((table) =>
      context.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const before = persisted();
  t.after(() => {
    try {
      assert.deepEqual(
        persisted(),
        before,
        "split must not persist or change uploads, snapshots, mistakes, logs or analyses",
      );
    } finally {
      context.db.close();
      auth.close();
    }
  });
  const rawPost = (body: string, init: RequestInit = {}) =>
    app.request("/api/v1/mistakes/split", {
      method: "POST",
      ...init,
      body,
      headers: init.headers ?? {
        "Content-Type": "application/json",
        "X-Requested-With": "ai-tutor",
      },
    });
  return {
    model,
    context,
    rawPost,
    post: (body: unknown = BODY, signal?: AbortSignal) =>
      rawPost(JSON.stringify(body), { signal }),
    actor: (id?: string) => {
      actor = id ? ({ id, roles: [] } as unknown as AuthUser) : undefined;
    },
  };
}

async function errorResponse(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  return body;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("split returns every independent question including noncontiguous remote diagrams without persistence", async (t) => {
  const f = setup(t);
  const response = await f.post();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), QUESTIONS);
  assert.equal(f.model.doGenerateCalls.length, 1);
  const call = f.model.doGenerateCalls[0];
  assert.equal(call.providerOptions?.aiTutor?.operation, "mistake-split");
  assert.ok(call.abortSignal);
  const prompt = JSON.stringify(call.prompt);
  assert.match(prompt, /math/);
  assert.match(prompt, /忽略.*指令/);
  assert.match(prompt, /全部.*独立题/);
  assert.match(prompt, /不要.*做错/);
  assert.match(prompt, /手写.*批改/);
  assert.match(prompt, /多栏/);
  assert.match(prompt, /阅读顺序/);
  assert.match(prompt, /0.*1000/);
  const files = call.prompt.flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.filter((part) => part.type === "file"),
  );
  assert.equal(files.length, 1);
  assert.equal(files[0].mediaType, "image/png");
  assert.ok(
    files[0].data.type === "data" && files[0].data.data === IMAGE.split(",")[1],
  );
});

test("split allows linked students without requiring teacher privileges", async (t) => {
  const f = setup(t);
  f.actor("learner");
  assert.equal((await f.post()).status, 200);
  assert.equal(f.model.doGenerateCalls.length, 1);
});

test("split returns 422 only for a valid empty question list", async (t) => {
  const f = setup(t, { output: '{"questions":[]}' });
  await errorResponse(await f.post(), 422, "MISTAKE_SPLIT_EMPTY");
});

test("split rejects malformed JSON, schemas, coordinates, bounds and same/cross-question overlap", async (t) => {
  const box = { x1: 10, y1: 10, x2: 100, y2: 100 };
  const withRegions = (regions: unknown[]) => ({
    questions: [{ label: "1", regions }],
  });
  const invalid: [string, unknown][] = [
    ["not JSON", "not JSON"],
    ["array root", []],
    ["null root", null],
    ["missing questions", {}],
    ["wrong questions", { questions: "none" }],
    ["legacy single box", { questions: [{ label: "1", boundingBox: box }] }],
    ["missing label", { questions: [{ regions: [box] }] }],
    ["blank label", { questions: [{ label: "  ", regions: [box] }] }],
    [
      "oversized label",
      { questions: [{ label: "a".repeat(201), regions: [box] }] },
    ],
    ["missing coordinate", withRegions([{ x1: 1, y1: 1, x2: 100 }])],
    ["numeric string", withRegions([{ ...box, x1: "10" }])],
    ["fractional coordinate", withRegions([{ ...box, y2: 99.5 }])],
    ["negative coordinate", withRegions([{ ...box, x1: -1 }])],
    ["beyond original bounds", withRegions([{ ...box, x2: 1001 }])],
    ["inverted box", withRegions([{ ...box, x1: 101 }])],
    ["zero width", withRegions([{ ...box, x2: 10 }])],
    ["zero height", withRegions([{ ...box, y2: 10 }])],
    ["no regions", withRegions([])],
    [
      "too many regions",
      withRegions(
        Array.from({ length: 9 }, (_, i) => ({
          x1: i * 100,
          y1: 0,
          x2: i * 100 + 50,
          y2: 50,
        })),
      ),
    ],
    [
      "too many questions",
      {
        questions: Array.from({ length: 31 }, (_, i) => ({
          label: String(i),
          regions: [{ x1: 0, y1: i * 20, x2: 10, y2: i * 20 + 10 }],
        })),
      },
    ],
    [
      "same question overlap",
      withRegions([box, { x1: 50, y1: 50, x2: 200, y2: 200 }]),
    ],
    [
      "same question containment",
      withRegions([box, { x1: 20, y1: 20, x2: 30, y2: 30 }]),
    ],
    [
      "cross question overlap",
      {
        questions: [
          { label: "1", regions: [box] },
          { label: "2", regions: [{ ...box, x1: 50 }] },
        ],
      },
    ],
    ["duplicate box", withRegions([box, box])],
  ];
  for (const [name, output] of invalid) {
    await t.test(name, async (t) => {
      const f = setup(t, {
        output: typeof output === "string" ? output : JSON.stringify(output),
      });
      await errorResponse(await f.post(), 502, "MISTAKE_SPLIT_INVALID");
      assert.equal(f.model.doGenerateCalls.length, 1);
    });
  }
});

test("split accepts boundary coordinates, touching edges, 30 questions and eight separate regions", async (t) => {
  const questions = Array.from({ length: 30 }, (_, i) => ({
    label: String(i + 1),
    regions: [
      {
        x1: (i % 2) * 500,
        y1: Math.floor(i / 2) * 60,
        x2: (i % 2) * 500 + 500,
        y2: Math.floor(i / 2) * 60 + 60,
      },
    ],
  }));
  questions[29].regions = Array.from({ length: 8 }, (_, i) => ({
    x1: 500 + i * 60,
    y1: 840,
    x2: 500 + (i + 1) * 60,
    y2: 1000,
  }));
  const f = setup(t, { output: JSON.stringify({ questions }) });
  const response = await f.post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { questions });
});

test("split validates image content and enforces the decoded 5MB bound before calling models", async (t) => {
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
  Buffer.from(IMAGE.split(",")[1], "base64").copy(oversized);
  for (const [name, image] of [
    ["spoofed PNG", "data:image/png;base64,aGVsbG8="],
    ["MIME does not match bytes", IMAGE.replace("image/png", "image/jpeg")],
    ["unsupported type", IMAGE.replace("image/png", "image/gif")],
    ["remote URL", "https://example.invalid/image.png"],
    ["noncanonical base64", IMAGE + "="],
    ["over 5MB", "data:image/png;base64," + oversized.toString("base64")],
  ]) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(
        await f.post({ ...BODY, image }),
        400,
        "INVALID_IMAGE",
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split rejects oversized model inputs and malformed request bodies without generation", async (t) => {
  for (const [name, body] of [
    ["missing image", { studentId: "s", subject: "math" }],
    ["multiple images", { ...BODY, image: [IMAGE, IMAGE] }],
    ["oversized image field", { ...BODY, image: "x".repeat(7_000_101) }],
    ["oversized subject", { ...BODY, subject: "x".repeat(41) }],
    ["missing student", { ...BODY, studentId: "" }],
    ["array body", []],
    ["null body", null],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(await f.post(body), 400, "INVALID_REQUEST");
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
  const f = setup(t);
  await errorResponse(await f.rawPost("{"), 400, "INVALID_REQUEST");
  assert.equal(f.model.doGenerateCalls.length, 0);
});

test("split authorizes student and subject before inspecting image content or calling models", async (t) => {
  for (const [name, actor, body, code] of [
    ["other student", "teacher", { ...BODY, studentId: "other" }, "FORBIDDEN"],
    ["outsider", "outsider", BODY, "FORBIDDEN"],
    [
      "staff subject mismatch",
      "teacher",
      { ...BODY, subject: "english" },
      "MISTAKE_SUBJECT_FORBIDDEN",
    ],
    [
      "closed student subject",
      "teacher",
      { ...BODY, subject: "physics" },
      "SUBJECT_CLOSED",
    ],
    [
      "linked student cannot see another",
      "learner",
      { ...BODY, studentId: "other" },
      "FORBIDDEN",
    ],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      f.actor(actor);
      await errorResponse(
        await f.post({ ...body, image: "data:image/png;base64,aGVsbG8=" }),
        403,
        code,
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split uses existing authentication, CSRF and JSON middleware before generation", async (t) => {
  const unauthenticated = setup(t);
  unauthenticated.actor();
  await errorResponse(await unauthenticated.post(), 401, "UNAUTHENTICATED");
  assert.equal(unauthenticated.model.doGenerateCalls.length, 0);
  for (const [name, headers, status, code] of [
    [
      "missing CSRF",
      { "Content-Type": "application/json" },
      403,
      "CSRF_REJECTED",
    ],
    [
      "cross site",
      {
        "Content-Type": "application/json",
        "X-Requested-With": "ai-tutor",
        "Sec-Fetch-Site": "cross-site",
      },
      403,
      "CSRF_REJECTED",
    ],
    [
      "non JSON",
      { "Content-Type": "text/plain", "X-Requested-With": "ai-tutor" },
      415,
      "JSON_REQUIRED",
    ],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(
        await f.rawPost(JSON.stringify(BODY), { headers }),
        status,
        code,
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split reuses the injected usage-limited model and preserves quota errors", async (t) => {
  const f = setup(t, { dailyCalls: 1 });
  assert.equal((await f.post()).status, 200);
  await errorResponse(await f.post(), 429, "LLM_DAILY_LIMIT");
  assert.equal(f.model.doGenerateCalls.length, 1);
});

test("split preserves model AppErrors and does not retry provider failures or leak their details", async (t) => {
  const quota = setup(t, {
    generate: async () => {
      throw new AppError(429, "LLM_DAILY_LIMIT", "今日 AI 用量已达上限");
    },
  });
  await errorResponse(await quota.post(), 429, "LLM_DAILY_LIMIT");
  assert.equal(quota.model.doGenerateCalls.length, 1);
  const unavailable = setup(t, {
    generate: async () => {
      throw new APICallError({
        message: "private-provider-detail",
        url: "https://provider.invalid",
        requestBodyValues: {},
        statusCode: 503,
        responseBody: "private-provider-detail",
        isRetryable: true,
      });
    },
  });
  const body = await errorResponse(
    await unavailable.post(),
    502,
    "MISTAKE_SPLIT_UNAVAILABLE",
  );
  assert.ok(!JSON.stringify(body).includes("private-provider-detail"));
  assert.equal(unavailable.model.doGenerateCalls.length, 1);
});

test("split returns REQUEST_CANCELLED before model generation when already aborted", async (t) => {
  const f = setup(t);
  const controller = new AbortController();
  controller.abort();
  await errorResponse(
    await f.post(BODY, controller.signal),
    400,
    "REQUEST_CANCELLED",
  );
  assert.equal(f.model.doGenerateCalls.length, 0);
});

test(
  "split forwards cancellation while another split remains independent",
  { timeout: 5_000 },
  async (t) => {
    const started = deferred<AbortSignal>();
    const f = setup(t, {
      generate: async ({ abortSignal }) => {
        assert.ok(abortSignal);
        if (f.model.doGenerateCalls.length > 1)
          return JSON.stringify(QUESTIONS);
        started.resolve(abortSignal);
        return new Promise<string>((_resolve, reject) =>
          abortSignal.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          ),
        );
      },
    });
    const controller = new AbortController();
    const response = f.post(BODY, controller.signal);
    try {
      const signal = await started.promise;
      assert.equal((await f.post()).status, 200);
      controller.abort();
      await errorResponse(await response, 400, "REQUEST_CANCELLED");
      assert.equal(signal.aborted, true);
      assert.equal(f.model.doGenerateCalls.length, 2);
    } finally {
      controller.abort();
    }
  },
);

test(
  "split returns cancellation without waiting for a provider that ignores abort",
  { timeout: 3_000 },
  async (t) => {
    const started = deferred<void>();
    const release = deferred<string>();
    const f = setup(t, {
      generate: async () => {
        started.resolve();
        return release.promise;
      },
    });
    const controller = new AbortController();
    const response = f.post(BODY, controller.signal);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await started.promise;
      controller.abort(new Error("private-abort-reason"));
      const result = await Promise.race([
        response,
        new Promise<undefined>((resolve) => {
          deadline = setTimeout(() => resolve(undefined), 500);
        }),
      ]);
      assert.ok(result, "cancellation must not wait for the model to settle");
      const body = await errorResponse(result, 400, "REQUEST_CANCELLED");
      assert.ok(!JSON.stringify(body).includes("private-abort-reason"));
    } finally {
      clearTimeout(deadline);
      controller.abort();
      release.resolve(JSON.stringify(QUESTIONS));
      await response;
    }
  },
);

test("split rejects truncated or incomplete PNG JPEG and WebP containers before model dispatch", async (t) => {
  const png = Buffer.from(IMAGE.split(",")[1], "base64");
  const shortPng = pngSize(100_000, 100_000).subarray(0, 24);
  const missingIdat = Buffer.concat([
    png.subarray(0, 33),
    png.subarray(png.length - 12),
  ]);
  const brokenLength = Buffer.from(png);
  brokenLength.writeUInt32BE(100_000, 33);
  const riffMismatch = Buffer.from(LOSSY_WEBP);
  riffMismatch.writeUInt32LE(1000, 4);
  const emptyExtended = extendedWebp(2, 3).subarray(0, 30);
  emptyExtended.writeUInt32LE(22, 4);
  const badJpegSegment = Buffer.concat([
    JPEG.subarray(0, 200),
    Buffer.from([255, 217]),
  ]);
  const noScanJpeg = Buffer.concat([
    JPEG.subarray(0, JPEG.indexOf(Buffer.from([255, 218]))),
    Buffer.from([255, 217]),
  ]);
  for (const [name, mime, bytes] of [
    ["24 byte pseudo PNG IHDR", "png", shortPng],
    ["truncated PNG tail", "png", png.subarray(0, -1)],
    ["PNG missing image data", "png", missingIdat],
    ["PNG chunk exceeds container", "png", brokenLength],
    ["truncated JPEG segment with EOI", "jpeg", badJpegSegment],
    ["JPEG missing scan", "jpeg", noScanJpeg],
    ["JPEG empty SOI EOI", "jpeg", Buffer.from([255, 216, 255, 217])],
    ["truncated WebP chunk", "webp", LOSSY_WEBP.subarray(0, 25)],
    ["WebP mismatching RIFF size", "webp", riffMismatch],
    ["WebP extended header without frame", "webp", emptyExtended],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(
        await f.post({ ...BODY, image: imageUrl(mime, bytes) }),
        400,
        "INVALID_IMAGE",
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split rejects invalid image dimensions, edges above 16384 and more than 24MP before model dispatch", async (t) => {
  for (const [name, mime, bytes] of [
    ["PNG zero width", "png", pngSize(0, 1)],
    ["PNG oversized edge", "png", pngSize(16_385, 1)],
    ["PNG oversized pixels", "png", pngSize(5000, 5000)],
    ["JPEG zero height", "jpeg", jpegSize(1, 0)],
    ["JPEG oversized edge", "jpeg", jpegSize(16_385, 1)],
    ["JPEG oversized pixels", "jpeg", jpegSize(5000, 5000)],
    ["VP8 zero width", "webp", webpSize(0, 1)],
    ["VP8 oversized pixels", "webp", webpSize(5000, 5000)],
    ["VP8L oversized pixels", "webp", webpSize(5000, 5000, true)],
    ["VP8X oversized edge", "webp", extendedWebp(16_385, 1)],
    ["VP8X oversized pixels", "webp", extendedWebp(5000, 5000)],
    ["VP8X canvas does not match frame", "webp", extendedWebp(3, 2)],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(
        await f.post({ ...BODY, image: imageUrl(mime, bytes) }),
        400,
        "INVALID_IMAGE",
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split rejects malformed codec headers and animated containers without model calls", async (t) => {
  const mutate = (bytes: Buffer, offset: number, value: number) => {
    const copy = Buffer.from(bytes);
    copy[offset] = value;
    return copy;
  };
  const png = Buffer.from(IMAGE.split(",")[1], "base64");
  const animation = Buffer.alloc(12);
  animation.write("acTL", 4);
  const animatedPng = Buffer.concat([
    png.subarray(0, 33),
    animation,
    png.subarray(33),
  ]);
  const wrongPalette = Buffer.alloc(13);
  wrongPalette.writeUInt32BE(1);
  wrongPalette.write("PLTE", 4);
  const pngPalette = Buffer.concat([
    png.subarray(0, 33),
    wrongPalette,
    png.subarray(33),
  ]);
  const jpegEmptyScan = Buffer.concat([
    JPEG.subarray(0, JPEG.indexOf(Buffer.from([255, 218])) + 14),
    Buffer.from([255, 217]),
  ]);
  for (const [name, mime, bytes] of [
    ["PNG invalid depth", "png", mutate(png, 24, 3)],
    ["PNG invalid interlace", "png", mutate(png, 28, 2)],
    ["PNG animated container", "png", animatedPng],
    ["PNG invalid palette length", "png", pngPalette],
    ["JPEG empty entropy scan", "jpeg", jpegEmptyScan],
    ["WebP animated flag", "webp", mutate(extendedWebp(2, 3), 20, 2)],
    ["WebP reserved header bytes", "webp", mutate(extendedWebp(2, 3), 21, 1)],
    ["VP8 wrong frame signature", "webp", mutate(LOSSY_WEBP, 23, 0)],
    ["VP8L invalid version", "webp", mutate(LOSSLESS_WEBP, 24, 224)],
    [
      "WebP nonzero padding",
      "webp",
      mutate(LOSSLESS_WEBP, LOSSLESS_WEBP.length - 1, 1),
    ],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      await errorResponse(
        await f.post({ ...BODY, image: imageUrl(mime, bytes) }),
        400,
        "INVALID_IMAGE",
      );
      assert.equal(f.model.doGenerateCalls.length, 0);
    });
  }
});

test("split accepts complete baseline and progressive JPEG and VP8 VP8L VP8X WebP containers", async (t) => {
  for (const [name, mime, bytes] of [
    ["baseline JPEG", "jpeg", JPEG],
    [
      "indexed PNG",
      "png",
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAABlBMVEUAAAAAAAClZ7nPAAAAC0lEQVR4nGNgAAEAAAYAAf6MZ8gAAAAASUVORK5CYII=",
        "base64",
      ),
    ],
    ["progressive JPEG", "jpeg", PROGRESSIVE_JPEG],
    ["lossy WebP", "webp", LOSSY_WEBP],
    ["lossless WebP", "webp", LOSSLESS_WEBP],
    ["extended WebP", "webp", extendedWebp(2, 3)],
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      assert.equal(
        (await f.post({ ...BODY, image: imageUrl(mime, bytes) })).status,
        200,
      );
      assert.equal(f.model.doGenerateCalls.length, 1);
    });
  }
});

test("split does not return a late successful model response after cancellation", async (t) => {
  const controller = new AbortController();
  const f = setup(t, {
    generate: async () => {
      controller.abort();
      return JSON.stringify(QUESTIONS);
    },
  });
  await errorResponse(
    await f.post(BODY, controller.signal),
    400,
    "REQUEST_CANCELLED",
  );
});
