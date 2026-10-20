# Architecture

## Directory structure

Accounts/permissions are a separate `modules/auth` backend and `features/auth` frontend module, sharing `packages/shared/src/auth.ts`. SQLite persistence lives in `infra/db`; tutoring stays public and independent. See [the account module guide](auth.md) for the migrated QuantumZhou scope, policies and API.
Ruoyu.Study 的仓库内学习功能按领域重写为 `learning`（学生、教职与图片采集）、`mistakes`、`homework` 和 `vocabulary` 模块；没有引入 .NET、Vue 或 PostgreSQL。学习模块共用独立的 SQLite `LearningContext`，注入会话认证、时钟、学生授权和事务。学习数据库与认证数据库分开，公开对话不依赖学习模块。

前端入口 `/learning`、`/learning/staff`、`/uploads`、`/mistakes`、`/homework`、`/vocabulary`、`/textbook-audio` 使用现有账户会话，支持 Next 的 basePath。接口分别挂载 `/api/v1/learning`、`uploads`、`mistakes`、`homework`、`vocabulary`、`textbook-audio`。学习写接口验证跨站请求与自定义请求头；数据权限以学生关联、教职分配与开放学科为准。

图片来源快照在业务事务内交接，保存独立字节与 revision，当前上传被编辑或删除不会改变历史来源。嵌套业务操作使用 SQLite savepoint。Lexarbor 继续负责词库与教材录音；只通过配置的外部地址读取，未配置或失败时明确报告不可用，不以模拟内容代替。

模块文档：[学生与教职](learning.md)、[图片采集](uploads.md)、[错题](mistakes.md)、[作业](homework.md)、[词汇与录音](vocabulary.md)。不迁入 SignaCore、Quaestura、Doctheca、Ruoyu.Admin 等独立仓库，也不导入真实用户数据。


```
apps/
  web/                      Next.js 前端，只负责界面，不写业务逻辑
    src/app/                页面入口
    src/features/<功能>/     conversation、auth、learning、mistakes、homework、vocabulary
    src/shared/             跨功能复用：api 客户端、通用组件、工具函数
  server/                   Hono 后端
    src/modules/<模块>/      按业务划分：*.routes.ts → *.service.ts → prompt/领域类型
    src/infra/              模型接入与认证数据库基础设施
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

首页采用移动端优先的学习桌面布局：页头左侧为品牌，右侧为圆形账户入口，统一进入 `/account`，由账户页按当前会话显示登录表单或账户信息。欢迎区保留机器人；拍题为横向主操作，相册与语音 / 打字并列为次操作，后者聚焦底部输入框（语音使用输入法能力）。独立的“我的学习空间”入口位于解题卡片下方，进入 `/learning`，不与即时问答操作混排。示例题位于其后，底部输入框保持可见，内容区域独立滚动。

进入对话后，页头仅显示“小智老师”和“新题”，不显示账户及学习空间入口；“新题”中断当前请求、清空对话与输入并返回首页。拍题和相册卡片保留可通过键盘聚焦的原生文件控件。布局验收覆盖 320、375、480 和 1066px 视口，无横向溢出。

## Future extensions

| Requirement | Approach |
|---|---|
| Save problems and conversations | Store questions, answers and conversations behind a conversation id so requests can send only the latest message |
| Too many errors on difficult problems / faster responses | Recognition and solving are already separate, so use `AppDeps` to inject two `LanguageModel` instances by purpose: a faster vision model for recognition and a stronger reasoning model for solving |
| Images are too large or need to be retained | Add `infra/storage` (object storage) and change the API to pass image URLs |
| WeChat mini program or app | Add `apps/miniprogram`, call `/api/v1` directly, and import types from `@ai-tutor/shared` |
| Incompatible API changes | Add `/api/v2` and retain the old version until all clients have upgraded |
