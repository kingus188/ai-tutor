# Architecture

## Directory structure

```
apps/
  web/                      Next.js 前端，只负责界面，不写业务逻辑
    src/app/                页面入口
    src/features/<功能>/     按功能划分：组件 + hook，互相不直接引用。目前只有 conversation（对话式主界面）
    src/shared/             跨功能复用：api 客户端、通用组件、工具函数
  server/                   Hono 后端
    src/modules/<模块>/      按业务划分：*.routes.ts → *.service.ts → prompt/领域类型
    src/infra/              与业务无关的技术能力：模型接入；以后放数据库、对象存储
    src/http/               错误格式、请求校验
    src/app.ts              装配：创建各模块 service、注入依赖、挂载路由
    src/config.ts           环境变量校验，启动时失败就退出
packages/
  shared/                   前后端接口契约
    "@ai-tutor/shared"          常量和类型，前端可以放心引用
    "@ai-tutor/shared/schemas"  zod 校验规则，只给后端用
```

## Dependency direction

- `routes` handles only HTTP: parsing, validation, calling the service, and returning results.
- `service` contains business logic and receives dependencies (AI SDK's `LanguageModel`) as parameters rather than instantiating infrastructure directly. Tests replace the model with AI SDK's `MockLanguageModelV4`; see `apps/server/test/api.test.ts`.
- Problem recognition/structured solving and streamed chat are independent services. Chat has no dependency on a precomputed or encrypted solution.
- All model calls use [AI SDK](https://ai-sdk.dev) (the `ai` package)'s `generateText` / `streamText`. Business code depends only on the `LanguageModel` type. The model provider is selected solely in `infra/llm/ai-sdk.ts`; currently `@ai-sdk/openai-compatible` uses the standard chat completions protocol.
- Streaming replies read the complete event stream from `streamText` (`result.stream`) rather than `textStream`: the latter ends silently on model errors, leaving the student with an empty reply.

## Current flow

1. The student submits text or an image. The frontend immediately calls `POST /api/v1/tutoring/chat` with user/assistant `messages`.
2. The model receives a direct-answer system prompt and the supplied conversation/images, and streams the answer and complete explanation back as UTF-8 text.
3. Completed turns remain in frontend memory and are sent again with each follow-up. Cancelling or opening a new conversation aborts the request/model operation. Failed or cancelled turns are not committed to the next request's history.

Optional JSON operations remain available: `/api/v1/problems/recognize` transcribes subject/question from text or an image, and `/api/v1/problems/solve` returns plaintext `{ answer, steps, points }`. Neither operation is a prerequisite for chat. Photograph-based structured solving still sends the original image and treats it as authoritative for diagram conditions.

The backend stores no conversation data and uses no solution encryption, hidden answer state or solution credential. Existing clients must send the actual question/history instead of relying on v0.1.1's encrypted state. The single-page frontend displays direct answers and supports follow-ups and stopping generation.

## Future extensions

| Requirement | Approach |
|---|---|
| Account login | Add `modules/auth`, add authentication middleware in `app.ts` for `/api/v1/*`, and pass `userId` to services as a parameter |
| Database | Add `infra/db`, inject it through `AppDeps`, and let each module define its own repository |
| Save problems and conversations | Store questions, answers and conversations behind a conversation id so requests can send only the latest message |
| Mistake notebook and weak knowledge areas | Add `modules/mistakes`, using the problem module's `points` and the tutoring conversation results |
| Too many errors on difficult problems / faster responses | Recognition and solving are already separate, so use `AppDeps` to inject two `LanguageModel` instances by purpose: a faster vision model for recognition and a stronger reasoning model for solving |
| Images are too large or need to be retained | Add `infra/storage` (object storage) and change the API to pass image URLs |
| WeChat mini program or app | Add `apps/miniprogram`, call `/api/v1` directly, and import types from `@ai-tutor/shared` |
| Incompatible API changes | Add `/api/v2` and retain the old version until all clients have upgraded |
