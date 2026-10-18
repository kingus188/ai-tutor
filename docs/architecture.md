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
    src/infra/              与业务无关的技术能力：模型接入、加密；以后放数据库、对象存储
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
- `service` contains business logic and receives dependencies (AI SDK's `LanguageModel` and `Sealer`) as parameters rather than instantiating infrastructure directly. Tests replace the model with AI SDK's `MockLanguageModelV4`; see `apps/server/test/api.test.ts`.
- Modules call one another through service interfaces. Currently the only dependency is `tutoring → problem` (to retrieve the model answer).
- All model calls use [AI SDK](https://ai-sdk.dev) (the `ai` package)'s `generateText` / `streamText`. Business code depends only on the `LanguageModel` type. The model provider is selected solely in `infra/llm/ai-sdk.ts`; currently `@ai-sdk/openai-compatible` uses the standard chat completions protocol.
- Streaming replies read the complete event stream from `streamText` (`result.stream`) rather than `textStream`: the latter ends silently on model errors, leaving the student with an empty reply.

## Current flow (MVP)

1. `POST /api/v1/problems/recognize`: image or text (one of the two) → recognize only the problem and subject, returning them promptly for the frontend to display.
2. `POST /api/v1/problems/solve`: the recognized problem (with the original image for photographed problems; the original image is authoritative for diagram conditions) → solve → return a `token` containing the model answer encrypted with AES-GCM.
3. `POST /api/v1/tutoring/chat`: `token` + conversation history → the server decrypts the model answer and adds it to the system prompt → stream the tutor's reply.

Recognition and solving use separate calls so the student can see the problem first: recognizing a complex diagram problem takes about 20 seconds, and solving it may take over a minute. The tradeoff is slightly more total time than a single call (about 2 extra seconds for simple problems). Both endpoints accept the request's cancellation signal, interrupting the model call when the student cancels or changes the problem.

The server currently stores no data. The frontend stores the conversation history and sends it in full on every turn.

The frontend has a single conversation page: when empty, it shows a welcome area (camera, photo library, typing, and example problems). Submitting a problem opens the conversation on the same page, with the recognized problem displayed as a problem card from the tutor.

## Future extensions

| Requirement | Approach |
|---|---|
| Account login | Add `modules/auth`, add authentication middleware in `app.ts` for `/api/v1/*`, and pass `userId` to services as a parameter |
| Database | Add `infra/db`, inject it through `AppDeps`, and let each module define its own repository |
| Save problems and conversations | Have the problem module store answers in the database and replace `token` with a problem id; have the tutoring module store conversations so requests send only the latest message |
| Mistake notebook and weak knowledge areas | Add `modules/mistakes`, using the problem module's `points` and the tutoring conversation results |
| Too many errors on difficult problems / faster responses | Recognition and solving are already separate, so use `AppDeps` to inject two `LanguageModel` instances by purpose: a faster vision model for recognition and a stronger reasoning model for solving |
| Images are too large or need to be retained | Add `infra/storage` (object storage) and change the API to pass image URLs |
| WeChat mini program or app | Add `apps/miniprogram`, call `/api/v1` directly, and import types from `@ai-tutor/shared` |
| Incompatible API changes | Add `/api/v2` and retain the old version until all clients have upgraded |
