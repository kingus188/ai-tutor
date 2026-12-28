import {
  studentContextSchema,
  tutoringChatRequestSchema,
} from "@ai-tutor/shared/schemas";
import type { TutoringChatRequest } from "@ai-tutor/shared";
import { z } from "zod";
import type { LanguageModel } from "ai";
import {
  firstQuestion,
  generateConversationTitle,
  titleCandidate,
} from "./conversation-title";
import { streamSSE } from "hono/streaming";
import { setTimeout as delay } from "node:timers/promises";
import { Hono, type Context } from "hono";
import { AppError, parseJsonBody } from "../../http/errors";
import { DEFAULT_TUTORING_MAX_CONCURRENT } from "../../concurrency";
import { acceptsEventStream, streamTutoringResponse } from "./chat-response";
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
import { QuestionDraft, questionTools } from "./question-tools";
import { turnIdentity } from "./turn-identity";
import { randomUUID } from "node:crypto";
import {
  operationOriginals,
  restoredImage,
  restoreImages,
  type SharedOriginals,
} from "./shared-originals";
import type { ExecutionRepository } from "./execution.repository";
import { TutoringAdmission, type AdmissionTicket } from "./admission";

// Tells the caller which special mode this answer used. Ordinary answers omit it.
const ANSWER_MODE_HEADER = "X-Tutor-Answer-Mode";
const EXECUTION_DEADLINE_MS = 5 * 60_000;
// The live execution view re-reads the snapshot; a quiet turn still gets a status event.
const EXECUTION_EVENT_POLL_MS = 750;
const EXECUTION_HEARTBEAT_MS = 10_000;

async function restoreExecution(
  execution: Awaited<ReturnType<ExecutionRepository["detail"]>>,
  originals?: SharedOriginals,
) {
  return {
    ...execution,
    input:
      execution.input && (await restoreImages([execution.input], originals))[0],
    inputs:
      execution.inputs && (await restoreImages(execution.inputs, originals)),
  };
}

export function tutoringRoutes(
  tutoring: TutoringService,
  options: {
    conversations?: ConversationRepository;
    titleModel?: LanguageModel;
    streamEventFlushMs?: number;
    memory?: MemoryService;
    learningUrl?: string;
    questionsEnabled?: boolean;
    admission?: TutoringAdmission;
  } = {},
): Hono {
  // Production passes one configured instance shared by both listeners (see index.ts);
  // the default only serves isolated test apps.
  const admission =
    options.admission ?? new TutoringAdmission(DEFAULT_TUTORING_MAX_CONCURRENT);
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
  if (options.conversations)
    router.route("/memories", memoryRoutes(options.conversations.memories));
  // Stateless title generation for a caller that owns the conversation.
  router.post("/title", async (c) => {
    const input = await parseJsonBody(
      c,
      z
        .strictObject({
          captions: z.array(z.string().trim().min(1).max(4000)).max(9),
          imageCount: z.number().int().min(0).max(9),
          answer: z.string().trim().min(1).max(40000),
          model: tutoringChatRequestSchema.shape.model,
        })
        .refine((q) => q.captions.length > 0 || q.imageCount > 0),
    );
    if (!options.titleModel)
      throw new AppError(503, "TITLE_UNAVAILABLE", "标题生成暂时不可用");
    try {
      const title = await titleCandidate(
        options.titleModel,
        { captions: input.captions, images: input.imageCount },
        input.answer,
        [],
        { chatModel: input.model },
      );
      return c.json({ title });
    } catch {
      throw new AppError(503, "TITLE_UNAVAILABLE", "标题生成暂时不可用");
    }
  });
  router.get("/conversations", async (c) => {
    const scope = owner(c, true);
    const filter = c.req.query("needsAttention");
    if (filter !== undefined && filter !== "true" && filter !== "false")
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "needsAttention 必须为 true 或 false",
      );
    return c.json(
      await repository().list(
        scope,
        c.req.query("includeIncomplete") === "true",
        filter === undefined ? undefined : filter === "true",
      ),
    );
  });
  // Images AI Tutor stores live in the requesting owner's own object space.
  const originalsFor = (c: Context, id: string) => {
    const scope = owner(c);
    const store = options.conversations?.images;
    return operationOriginals(
      c,
      options.learningUrl,
      id,
      scope && store ? { store, owner: scope } : undefined,
    );
  };
  router.get("/conversations/:id", async (c) => {
    const scope = owner(c, true),
      id = c.req.param("id");
    const detail = await repository().detail(scope, id);
    const originals = originalsFor(c, id);
    const latest =
      c.req.query("execution") === "true" &&
      (await repository().executions.latest(scope, id));
    return c.json({
      ...detail,
      messages: await restoreImages(detail.messages, originals),
      ...(latest && { execution: await restoreExecution(latest, originals) }),
    });
  });
  const chat = async (
    c: Context,
    request: TutoringChatRequest,
    resumeId?: string,
    resumeOriginals?: SharedOriginals,
    resumeTicket?: AdmissionTicket,
  ) => {
    const scope = owner(c, request.conversationId !== undefined);
    if (!scope) {
      const ticket = admission.admit();
      try {
        const response = await streamTutoringResponse(c, tutoring, request, {
          ...options,
          // The shared cap must not be held indefinitely by a stalled stateless turn.
          deadlineMs: EXECUTION_DEADLINE_MS,
          release: ticket.release,
        });
        if (request.answerMode)
          response.headers.set(ANSWER_MODE_HEADER, request.answerMode);
        return response;
      } catch (error) {
        ticket.release();
        throw error;
      }
    }
    // Saved conversations here have no review record or per-turn effort of their own.
    if (request.answerMode)
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "回答模式仅支持由调用方保存会话的请求",
      );
    const executions = repository().executions;
    const clientId = resumeId
      ? undefined
      : c.req.header("X-Client-Execution-Id")?.toLowerCase();
    if (clientId !== undefined) {
      if (!z.uuidv4().safeParse(clientId).success)
        throw new AppError(
          400,
          "INVALID_REQUEST",
          "执行编号必须是随机 UUID v4",
        );
      await executions.assertUnusedId(clientId);
    }
    // Reserved synchronously after the last check; every exit until the stream owns
    // `release` frees it. `start` re-checks the client id inside its transaction.
    const ticket = resumeTicket ?? admission.admit(scope);
    try {
      return await admitted(
        c,
        request,
        scope,
        ticket,
        clientId,
        resumeId,
        resumeOriginals,
      );
    } catch (error) {
      ticket.release();
      throw error;
    }
  };
  const admitted = async (
    c: Context,
    request: TutoringChatRequest,
    scope: string,
    ticket: AdmissionTicket,
    clientId?: string,
    resumeId?: string,
    resumeOriginals?: SharedOriginals,
  ) => {
    const executions = repository().executions;
    const originals =
      resumeOriginals ??
      originalsFor(c, request.conversationId ?? randomUUID());
    let turn: ConversationTurn;
    try {
      turn = await repository().beginOperation(scope, request, originals);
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
    ticket.identify(turn.id);
    let executionId: string;
    try {
      if (c.req.raw.signal.aborted)
        throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      executionId = await executions.start(
        scope,
        turn.id,
        originals
          ? {
              ...request,
              messages: request.messages.map((m) =>
                m.image ? { ...m, image: originals.stored(m.image) } : m,
              ),
            }
          : request,
        turn.revision,
        resumeId,
        clientId,
      );
    } catch (error) {
      turn.release();
      throw error;
    }
    c.header("X-Execution-Id", executionId);
    ticket.identify(turn.id, executionId);
    const operation = new AbortController();
    const deadline = setTimeout(
      () =>
        operation.abort(new AppError(504, "EXECUTION_TIMEOUT", "回答生成超时")),
      EXECUTION_DEADLINE_MS,
    );
    deadline.unref();
    try {
      await executions.register(scope, executionId, () => operation.abort());
    } catch (error) {
      clearTimeout(deadline);
      // The row was committed as running: end it, or it blocks resume until restart.
      // When the service is stopping, the next start marks it interrupted instead: the
      // pool may already be closing.
      if (!(error instanceof AppError && error.code === "SERVICE_STOPPING"))
        await executions
          .fail(
            scope,
            executionId,
            error instanceof AppError ? error.code : "GENERATION_FAILED",
          )
          .catch((failure) =>
            console.error(
              "tutoring: failed to end an unregistered execution",
              failure,
            ),
          );
      executions.release(executionId);
      turn.release();
      throw error;
    }
    originals?.useExecutionSignal(operation.signal);
    let titleSaved: Promise<void> | undefined;
    const release = () => {
      ticket.release();
      clearTimeout(deadline);
      turn.release();
      // Allow follow-up turns immediately, but keep the database open at shutdown.
      if (titleSaved)
        void titleSaved.then(() => executions.release(executionId));
      else executions.release(executionId);
    };
    const memory = acceptsEventStream(c) ? options.memory : undefined;
    const sourcePosition = turn.messages.length - 1;
    let draft: QuestionDraft | undefined;
    try {
      const inputKey = turnIdentity({ ...request, messages: turn.messages });
      const initial = options.questionsEnabled
        ? await repository().questions.draft(
            scope,
            turn.id,
            executionId,
            inputKey,
          )
        : undefined;
      const saveDraft = async (state: NonNullable<typeof initial>) => {
        if (originals)
          for (const asset of state.assets) await originals.keep(asset.image);
        return repository().questions.saveDraft(
          scope,
          turn.id,
          executionId,
          {
            ...state,
            assets: state.assets.map((a) => ({
              ...a,
              image: originals?.stored(a.image) ?? a.image,
            })),
          },
          inputKey,
        );
      };
      if (initial) {
        initial.assets = await restoreImages(initial.assets, originals);
        await saveDraft(initial);
      }
      if (options.questionsEnabled) {
        // Earlier turns' question images, loaded once for the draft's synchronous checks.
        const persisted = await repository().questions.assets(
          scope,
          turn.id,
          QuestionDraft.previousAssetIds(turn.messages),
        );
        // The draft's checks are synchronous: read AI Tutor's own stored crops now.
        // Shared originals resolve as before, from what this operation already read.
        for (const asset of await restoreImages(
          [...persisted.values()].filter((asset) =>
            asset.image.startsWith("blob:"),
          ),
          originals,
        ))
          persisted.set(asset.id, asset);
        draft = new QuestionDraft(
          turn.messages,
          (id) => {
            const asset = persisted.get(id);
            if (!asset)
              throw new AppError(404, "QUESTION_ASSET_NOT_FOUND", "题图不存在");
            return { ...asset, image: restoredImage(asset.image, originals) };
          },
          saveDraft,
          initial,
        );
      }
    } catch (error) {
      await executions
        .fail(
          scope,
          executionId,
          operation.signal.reason instanceof AppError
            ? operation.signal.reason.code
            : "QUESTION_PREPARATION_FAILED",
        )
        .catch((failure) =>
          console.error("tutoring: failed to record preparation", failure),
        );
      release();
      throw error;
    }
    let memorySnapshot: MemorySnapshot | undefined;
    return streamTutoringResponse(
      c,
      tutoring,
      { ...request, messages: turn.messages },
      {
        streamEventFlushMs: options.streamEventFlushMs,
        storage: turn.storage,
        // A fresh operation capability is never copied into saved request/checkpoint data.
        tools:
          options.learningUrl &&
          /^[a-f0-9]{64}$/.test(c.req.header(LEARNING_TOKEN_HEADER) ?? "")
            ? {
                ...learningTools(
                  options.learningUrl,
                  c.req.header(LEARNING_TOKEN_HEADER)!,
                ),
                ...(draft
                  ? questionTools(
                      options.learningUrl,
                      c.req.header(LEARNING_TOKEN_HEADER)!,
                      draft,
                    )
                  : {}),
              }
            : undefined,
        conversationId: turn.id,
        executionId,
        selectMemories:
          memory &&
          (async (signal) => {
            memorySnapshot = await repository().memories.snapshot(scope);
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
        execution: operation,
        onRetry: () => executions.markRetry(executionId),
        onReasoning: (delta) => executions.appendReasoning(executionId, delta),
        progress: (answer) => executions.progress(scope, executionId, answer),
        failed: (code) => executions.fail(scope, executionId, code),
        complete: async (answer) => {
          const questions = draft?.finish();
          await turn.complete(
            answer,
            async (tx) => {
              await executions.complete(tx, scope, executionId, answer);
              await repository().questions.forgetDraft(tx, scope, executionId);
            },
            questions,
          );
          // The committed answer is visible and the revision has advanced, so a follow-up
          // may start now; post-answer memory and title calls are not admitted work.
          ticket.release();
          turn.release();
          if (turn.revision === 0 && options.titleModel) {
            const id = turn.id;
            titleSaved = generateConversationTitle(
              options.titleModel,
              firstQuestion(turn.messages),
              answer,
              questions?.meta.problems.map((p) => p.statement) ?? [],
              request.model,
            )
              .then(async (title) => {
                if (title)
                  await repository().saveFirstTurnTitle(scope, id, title);
              })
              .catch(() =>
                console.warn(
                  "Conversation title unavailable; retaining fallback",
                ),
              );
          }
        },
        release,
      },
    );
  };
  // Check ownership before exposing the live reasoning buffer or the answer checkpoint.
  router.get("/executions/:id/events", async (c) => {
    const scope = owner(c, true),
      id = c.req.param("id"),
      executions = repository().executions;
    let state = await executions.snapshot(scope, id);
    c.header("X-Conversation-Id", state.conversationId);
    c.header("X-Execution-Id", id);
    const response = streamSSE(c, async (out) => {
      const viewer = new AbortController();
      out.onAbort(() => viewer.abort());
      const signal = AbortSignal.any([viewer.signal, c.req.raw.signal]);
      let previous: string | undefined;
      let reasoning = state.reasoning;
      let reasoningOffset = 0;
      let retrying = false,
        heartbeat = Date.now();
      while (!signal.aborted) {
        const newAttempt = state.reasoning && state.reasoning !== reasoning;
        // Keep the subscribed buffer through the final poll even if the generator has released it.
        reasoning = state.reasoning ?? reasoning;
        const summary = reasoning?.text ?? "";
        if (
          previous === undefined ||
          newAttempt ||
          !state.answer.startsWith(previous)
        ) {
          await out.writeSSE({
            event: "snapshot",
            data: JSON.stringify({ text: state.answer, reasoning: summary }),
          });
        } else {
          if (summary.length > reasoningOffset)
            await out.writeSSE({
              event: "reasoning",
              data: JSON.stringify({ text: summary.slice(reasoningOffset) }),
            });
          if (state.answer.length > previous.length)
            await out.writeSSE({
              event: "text",
              data: JSON.stringify({
                text: state.answer.slice(previous.length),
              }),
            });
        }
        reasoningOffset = summary.length;
        previous = state.answer;
        if (state.status !== "running") {
          await out.writeSSE({
            event: "terminal",
            data: JSON.stringify({
              status: state.status,
              errorCode: state.errorCode,
            }),
          });
          return;
        }
        if (
          state.retrying !== retrying ||
          Date.now() - heartbeat >= EXECUTION_HEARTBEAT_MS
        ) {
          retrying = state.retrying;
          heartbeat = Date.now();
          await out.writeSSE({
            event: "status",
            data: JSON.stringify({ retrying }),
          });
        }
        try {
          await delay(EXECUTION_EVENT_POLL_MS, undefined, { signal });
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
        state = await executions.snapshot(scope, id);
      }
    });
    response.headers.set("Cache-Control", "no-store, no-transform");
    return response;
  });
  router.get("/executions/:id", async (c) => {
    const execution = await repository().executions.detail(
      owner(c, true),
      c.req.param("id"),
    );
    return c.json(
      await restoreExecution(
        execution,
        originalsFor(c, execution.conversationId),
      ),
    );
  });
  router.post("/executions/:id/stop", async (c) => {
    const scope = owner(c, true);
    const execution = await repository().executions.cancel(
      scope,
      c.req.param("id"),
    );
    if (execution.status === "cancelled")
      admission.releaseExecution(scope, execution.id);
    return c.json(
      await restoreExecution(
        execution,
        originalsFor(c, execution.conversationId),
      ),
    );
  });
  router.get("/conversations/:id/assets/:assetId", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id")),
      assetId = z.uuid().safeParse(c.req.param("assetId"));
    if (!id.success || !assetId.success)
      throw new AppError(400, "INVALID_REQUEST", "无效的题图");
    const asset = await repository().questions.asset(
      owner(c, true),
      id.data,
      assetId.data,
    );
    return c.json((await restoreImages([asset], originalsFor(c, id.data)))[0]);
  });
  router.get("/conversations/:id/questions", async (c) =>
    c.json({
      jobs: await repository().questions.status(
        owner(c, true),
        c.req.param("id"),
      ),
    }),
  );
  router.post("/executions/:id/resume", async (c) => {
    const scope = owner(c, true);
    const input = await parseJsonBody(
      c,
      z.object({ studentContext: studentContextSchema.optional() }),
    );
    const previous = await repository().executions.resume(
      scope,
      c.req.param("id"),
    );
    const originals = originalsFor(c, previous.conversationId);
    // Admit a model-backed resume before restoring its original images.
    const ticket =
      previous.status === "completed" ? undefined : admission.admit(scope);
    let request: TutoringChatRequest;
    try {
      request = {
        ...previous.request,
        messages: await restoreImages(previous.request.messages, originals),
      };
    } catch (error) {
      ticket?.release();
      throw error;
    }
    if (!ticket) {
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
        request,
        { conversationId: previous.conversationId, executionId: previous.id },
      );
    }
    try {
      return await chat(
        c,
        {
          ...request,
          ...(input.studentContext
            ? { studentContext: input.studentContext }
            : {}),
        },
        previous.id,
        originals,
        ticket,
      );
    } catch (error) {
      ticket.release();
      throw error;
    }
  });
  return router.post("/chat", async (c) =>
    chat(c, await parseJsonBody(c, tutoringChatRequestSchema)),
  );
}
