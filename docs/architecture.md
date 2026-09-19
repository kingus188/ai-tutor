# 架构说明

## 目录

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

## 依赖方向

- `routes` 只做 HTTP：解析、校验、调用 service、返回结果。
- `service` 写业务逻辑，通过参数拿到依赖（AI SDK 的 `LanguageModel`、`Sealer`），不直接 new 基础设施。测试时换成 AI SDK 自带的 `MockLanguageModelV4`，见 `apps/server/test/api.test.ts`。
- 模块之间通过 service 接口调用。目前只有 `tutoring → problem`（取出标准解答）。
- 模型调用统一用 [AI SDK](https://ai-sdk.dev)（`ai` 包）的 `generateText` / `streamText`，业务代码只依赖 `LanguageModel` 类型。具体接哪家模型只在 `infra/llm/ai-sdk.ts` 里决定，目前用 `@ai-sdk/openai-compatible` 走标准 chat completions 协议。
- 流式回复读 `streamText` 的完整事件流（`result.stream`），不用 `textStream`：后者遇到模型报错会静默结束，学生会看到空白回复。

## 当前流程（MVP）

1. `POST /api/v1/problems/recognize`：图片或文字（二选一）→ 只识别题目和学科，尽快返回给前端显示。
2. `POST /api/v1/problems/solve`：识别出的题目（拍照时附原图，图形条件以原图为准）→ 解题 → 返回用 AES-GCM 加密的标准解答 `token`。
3. `POST /api/v1/tutoring/chat`：`token` + 对话记录 → 服务端解密出标准解答并放进 system prompt → 流式返回老师的回复。

识别和解题拆成两次调用，是为了让学生先看到题目：复杂图形题识别约 20 秒，解题可能一分钟以上。代价是总耗时比一次调用略长（简单题约多 2 秒）。两个接口都接收请求的取消信号，学生取消或换题时会中断模型调用。

服务端现在不保存任何数据，对话记录由前端保存，每轮完整发送。

前端只有一个对话页：没有内容时显示欢迎区（拍题、相册、打字、示例题），提交题目后在同一页展开对话，识别出的题目作为老师发出的题目卡片显示。

## 以后怎么扩展

| 需求 | 做法 |
|---|---|
| 账号登录 | 新建 `modules/auth`，在 `app.ts` 对 `/api/v1/*` 加鉴权中间件，service 通过参数拿到 `userId` |
| 数据库 | 新建 `infra/db`，在 `AppDeps` 里注入，各模块自己写 repository |
| 保存题目和会话 | problem 模块把解答存进数据库，`token` 换成题目 id；tutoring 模块保存对话，请求只发最新一条消息 |
| 错题本、薄弱知识点 | 新建 `modules/mistakes`，数据来自 problem 的 `points` 和 tutoring 的对话结果 |
| 难题解错率高 / 想更快 | 识别和解题已经分开，可以在 `AppDeps` 里按用途注入两个 `LanguageModel`：识别用更快的视觉模型，解题用推理更强的模型 |
| 图片太大、需要留存 | 新建 `infra/storage`（对象存储），接口里改为传图片 URL |
| 微信小程序或 App | 新建 `apps/miniprogram`，直接调用 `/api/v1`，类型从 `@ai-tutor/shared` 引用 |
| 不兼容的接口改动 | 新增 `/api/v2`，旧版本保留到所有客户端升级完 |
