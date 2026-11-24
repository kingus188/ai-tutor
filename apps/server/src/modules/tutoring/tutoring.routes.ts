import {
  studentContextSchema,
  tutoringChatRequestSchema,
} from "@ai-tutor/shared/schemas";
import type { TutoringChatRequest } from "@ai-tutor/shared";
import { z } from "zod";
import { Hono, type Context } from "hono";
import { AppError, parseJsonBody } from "../../http/errors";
import { streamTutoringResponse } from "./chat-response";
import type { TutoringService } from "./tutoring.service";
import type {
  ConversationRepository,
  ConversationTurn,
} from "./conversation.repository";
import { agentOwner as owner } from "./agent-owner";
import { memoryRoutes } from "./memory.routes";
import type { MemoryService } from "./memory.service";
import type { MemorySnapshot } from "./memory.repository";
import { LEARNING_TOKEN_HEADER, learningTools } from "./learning-tools";
import { mistakeWriter } from "./mistake-writer";
import { QuestionDraft, questionTools } from "./question-tools";
import { turnIdentity } from "./turn-identity";
import { timingSafeEqual } from "node:crypto";
import type { QuestionAnalysisService } from "./question-analysis";

export function tutoringRoutes(
  tutoring: TutoringService,
  options: {
    conversations?: ConversationRepository;
    ndjsonFlushMs?: number;
    memory?: MemoryService;
    learningUrl?: string;
    questionsEnabled?: boolean;
    collectionToken?: string;
    questionAnalysis?: QuestionAnalysisService;
  } = {},
): Hono {
  const repository = () => {
    if (!options.conversations)
      throw new AppError(
        503,
        "CONVERSATIONS_UNAVAILABLE",
        "会话存储暂时不可用",
      );
    return options.conversations;
  };
  const router = new Hono();
  router.delete("/conversations", (c) =>
    c.json({ deletedCount: repository().clear(owner(c, true)!) }),
  );
  if (options.conversations)
    router.route("/memories", memoryRoutes(options.conversations.memories));
  router.get("/conversations", (c) =>
    c.json(
      repository().list(
        owner(c, true)!,
        c.req.query("includeIncomplete") === "true",
      ),
    ),
  );
  router.get("/conversations/:id", (c) => {
    const scope = owner(c, true)!,
      id = c.req.param("id");
    const detail = repository().detail(scope, id);
    return c.json(
      c.req.query("execution") === "true"
        ? { ...detail, execution: repository().executions.latest(scope, id) }
        : detail,
    );
  });
  const chat = async (
    c: Context,
    request: TutoringChatRequest,
    resumeId?: string,
  ) => {
    const scope = owner(c, request.conversationId !== undefined);
    if (!scope) return streamTutoringResponse(c, tutoring, request, options);
    let turn: ConversationTurn;
    try {
      turn = repository().begin(scope, request);
    } catch (error) {
      if (error instanceof AppError) throw error;
      console.error("Agent conversation: storage unavailable", error);
      throw new AppError(
        500,
        "CONVERSATION_SAVE_FAILED",
        "会话保存失败，请稍后重试",
      );
    }
    c.header("X-Conversation-Id", turn.id);
    const executions = repository().executions;
    let executionId: string;
    try {
      executionId = executions.start(
        scope,
        turn.id,
        request,
        turn.revision,
        resumeId,
      );
    } catch (error) {
      turn.release();
      throw error;
    }
    c.header("X-Execution-Id", executionId);
    const memory = c.req
      .header("Accept")
      ?.split(",")
      .some((value) => value.trim().split(";")[0] === "text/event-stream")
      ? options.memory
      : undefined;
    const sourcePosition = turn.messages.length - 1;
    let draft: QuestionDraft | undefined;
    let questionSourcePosition = sourcePosition;
    while (
      questionSourcePosition >= 0 &&
      turn.messages[questionSourcePosition].role !== "user"
    ) {
      questionSourcePosition--;
    }
    const operationId =
      questionSourcePosition >= 0
        ? c.req.header("X-Question-Operation")
        : undefined;
    try {
      if (options.questionsEnabled && operationId) {
        if (!z.uuid().safeParse(operationId).success)
          throw new AppError(400, "INVALID_REQUEST", "无效的题目整理任务");
        repository().questions.bindOperation(
          operationId,
          scope,
          turn.id,
          executionId,
          questionSourcePosition,
        );
      }
      const inputKey = turnIdentity({ ...request, messages: turn.messages });
      const initial = options.questionsEnabled
        ? repository().questions.draft(scope, turn.id, executionId, inputKey)
        : undefined;
      if (initial)
        repository().questions.saveDraft(
          scope,
          turn.id,
          executionId,
          initial,
          inputKey,
        );
      draft = options.questionsEnabled
        ? new QuestionDraft(
            turn.messages,
            (id) => repository().questions.asset(scope, turn.id, id),
            (state) =>
              repository().questions.saveDraft(
                scope,
                turn.id,
                executionId,
                state,
                inputKey,
              ),
            initial,
          )
        : undefined;
    } catch (error) {
      executions.fail(scope, executionId, "QUESTION_PREPARATION_FAILED");
      turn.release();
      throw error;
    }
    let memorySnapshot: MemorySnapshot | undefined;
    return streamTutoringResponse(
      c,
      tutoring,
      { ...request, messages: turn.messages },
      {
        ndjsonFlushMs: options.ndjsonFlushMs,
        storage: turn.storage,
        // A fresh operation capability is never copied into saved request/checkpoint data.
        tools:
          options.learningUrl &&
          /^[a-f0-9]{64}$/.test(c.req.header(LEARNING_TOKEN_HEADER) ?? "")
            ? {
                ...learningTools(
                  options.learningUrl,
                  c.req.header(LEARNING_TOKEN_HEADER)!,
                  undefined,
                  options.questionAnalysis
                    ? { service: options.questionAnalysis, owner: scope }
                    : undefined,
                ),
                // Resuming a generation cannot repeat an unconfirmed business write.
                ...(!resumeId && !options.questionsEnabled
                  ? mistakeWriter(
                      options.learningUrl,
                      c.req.header(LEARNING_TOKEN_HEADER)!,
                      turn.messages,
                    )
                  : {}),
                ...(draft
                  ? questionTools(
                      options.learningUrl,
                      c.req.header(LEARNING_TOKEN_HEADER)!,
                      draft,
                      undefined,
                      !!operationId,
                    )
                  : {}),
              }
            : undefined,
        conversationId: turn.id,
        executionId,
        selectMemories:
          memory &&
          ((signal) => {
            memorySnapshot = repository().memories.snapshot(scope);
            return memory.select(
              scope,
              request.messages.at(-1)!.content,
              signal,
            );
          }),
        learnMemories:
          memory &&
          ((signal) => {
            if (!memorySnapshot)
              throw new AppError(503, "MEMORY_UNAVAILABLE", "辅导记忆暂不可用");
            return memory.learn(
              scope,
              turn.id,
              sourcePosition,
              signal,
              memorySnapshot,
            );
          }),
        registerAbort: (abort) =>
          executions.register(scope, executionId, abort),
        progress: (answer) => executions.progress(scope, executionId, answer),
        failed: (code) => executions.fail(scope, executionId, code),
        complete: (answer) =>
          turn.complete(
            answer,
            () => {
              executions.complete(scope, executionId, answer);
              repository().questions.forgetDraft(scope, executionId);
            },
            draft?.finish(),
          ),
        release: () => {
          executions.release(executionId);
          turn.release();
        },
      },
    );
  };
  router.get("/executions/:id", (c) =>
    c.json(repository().executions.detail(owner(c, true)!, c.req.param("id"))),
  );
  router.post("/executions/:id/stop", (c) =>
    c.json(repository().executions.cancel(owner(c, true)!, c.req.param("id"))),
  );
  router.get("/conversations/:id/assets/:assetId", (c) => {
    const id = z.uuid().safeParse(c.req.param("id")),
      assetId = z.uuid().safeParse(c.req.param("assetId"));
    if (!id.success || !assetId.success)
      throw new AppError(400, "INVALID_REQUEST", "无效的题图");
    return c.json(
      repository().questions.asset(owner(c, true)!, id.data, assetId.data),
    );
  });
  router.get("/conversations/:id/questions", (c) =>
    c.json({
      jobs: repository().questions.status(owner(c, true)!, c.req.param("id")),
    }),
  );
  router.get("/question-operations/:id", (c) => {
    const actual = Buffer.from(c.req.header("X-Question-Collection-Key") ?? ""),
      expected = Buffer.from(options.collectionToken ?? "");
    if (
      !expected.length ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new AppError(401, "UNAUTHORIZED", "后台身份无效");
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success)
      throw new AppError(400, "INVALID_REQUEST", "无效的题目整理任务");
    const result = repository().questions.exportOperation(
      owner(c, true)!,
      id.data,
    );
    return c.json(
      c.req.query("checkOnly") === "true" && result.status === "completed"
        ? { status: result.status, fingerprint: result.fingerprint }
        : result,
    );
  });
  router.post("/executions/:id/resume", async (c) => {
    const scope = owner(c, true)!;
    const input = await parseJsonBody(
      c,
      z.object({ studentContext: studentContextSchema.optional() }),
    );
    const previous = repository().executions.resume(scope, c.req.param("id"));
    if (previous.status === "completed") {
      c.header("X-Conversation-Id", previous.conversationId);
      c.header("X-Execution-Id", previous.id);
      return streamTutoringResponse(
        c,
        {
          chat: async () =>
            (async function* () {
              yield { type: "text" as const, text: previous.answer };
            })(),
        },
        previous.request,
        { conversationId: previous.conversationId, executionId: previous.id },
      );
    }
    return chat(
      c,
      {
        ...previous.request,
        ...(input.studentContext
          ? { studentContext: input.studentContext }
          : {}),
      },
      previous.id,
    );
  });
  return router.post("/chat", async (c) =>
    chat(c, await parseJsonBody(c, tutoringChatRequestSchema)),
  );
}
