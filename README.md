# AI Tutor Agent API

专注 Agent 执行的私有后端：接收文字、图片和对话，使用 Pi Harness 调用模型并流式返回答案，支持会话保存和恢复。Ruoyu.Study 或其他受信任调用方负责用户认证、界面和业务数据。

保留聊天、会话历史与执行检查点、题目识别、结构化解题、多模型选择与自动切换、调用限额、运行统计、取消与资源释放。不再提供独立网页、账号体系或学习业务。

## 本地运行

需要 Node.js >= 22.19。基础运行需要模型凭据；可选错题整理还需要后台服务密钥和指定的整理/深入分析模型配置。

```sh
npm ci
cp .env.example .env
# 在运行环境或 .env 中设置真实 LLM_API_KEY
npm run dev
```

主入口默认监听 `127.0.0.1:8787`，`HOST` 只接受回环地址。无用户登录的 Agent API 仅供受信任后端调用，拒绝包含 `Origin` 或 `Sec-Fetch-Site` 的请求。跨主机可使用来源受限的 Ruoyu 入口，不能无保护地转发到公网。

## Ruoyu 接入

Ruoyu 的接口和请求格式保持不变。将其现有 `AiTutorService:Url` / `AI_TUTOR_URL` 指向本服务的受限地址，不追加 `/api/v1`。`RUOYU_COMPAT_PORT` 可配置额外的 BFF 入口：`RUOYU_COMPAT_HOST` 默认 0.0.0.0，启用非回环监听时必须用 `RUOYU_COMPAT_ALLOWED_IPS` 指定调用方 IP 或 CIDR；本机调用可设 `RUOYU_COMPAT_HOST=127.0.0.1`。白名单按实际 TCP 来源校验，不信任转发头。此入口提供推理、归属隔离的会话、模型列表和健康检查，不提供模型管理接口。

未携带会话归属标识的旧请求仍提交完整 `messages`（含历史原图），保持无状态。现有 Ruoyu BFF 无需修改即可继续调用。

新学生端接入使用 `X-Agent-Owner` 与可选 `studentContext`（年级、年级名称、称呼），通过 `Accept: text/event-stream` 请求 SSE。响应提供会话和执行 UUID；`done` 只在答案及历史事务成功后发送。按归属查询执行、停止、显式恢复和读取未完成会话的接口见 [API](docs/api.md#execution-control)。这些能力需要配套更新的 Ruoyu BFF；不自动降级旧协议。

For student-requested mistake review and saving, set `RUOYU_LEARNING_URL` to the trusted User Portal `/api/ai-tutor/learning/` callback base. With a fresh BFF-issued operation capability, the model can find confirmed mistakes, inspect selected question images, guide review and submit a user-uploaded original when the student explicitly asks to save it. The BFF rechecks student access on every callback; submissions use the existing recognition/review workflow and remain unavailable during generation resume. Without callback configuration ordinary tutoring remains available. See [Mistake tools](docs/api.md#mistake-tools) for budgets, capability lifecycle, submission limits and deployment affinity.

## 会话保存

受信任后端通过 `X-Agent-Owner` 传入会话归属标识（去首尾空白后 1–128 字符），服务不自行管理账号。首轮调用原聊天接口时携带该头，响应返回 `X-Conversation-Id`；完成后题目、原图和答案保存到 SQLite。续聊携带相同归属头、`conversationId` 和本轮用户消息，由服务读取历史。`GET /api/v1/tutoring/conversations` 列出该归属的完整会话，`GET /api/v1/tutoring/conversations/:id` 读取详情；跨归属访问返回 404。

归属标识应由后端根据已认证的用户或租户生成，不能直接信任浏览器传入的值。取消、模型失败和保存失败的回合不会进入完整历史；推理过程只转发，不持久化。Pi 检查点保存在同一数据库，重启后可读取历史；崩溃中断的执行可用原会话 ID 和原输入重试恢复，具体边界见 [API](docs/api.md#saved-sessions)。

会话、执行状态和辅导记忆按同一归属隔离。归属 SSE 调用在完成后提炼有原文证据的文字记忆，答疑前由模型选择相关条目；提供版本化更正/删除接口，记忆失败不撤销已保存回答。额外调用只发送问题/回答文字和已有记忆，不附加图片、背景资料、归属标识或登录凭据，沿用现有模型路由与额度；详情见 [辅导记忆](docs/api.md#tutoring-memory)。执行仓库按单 Node 写入进程设计，两个监听器共享它；不能直接以多个独立进程共同写入同一执行库。

## 运行状态与升级

`AGENT_DATABASE_PATH` 用于模型运行状态和新 Agent 会话。默认沿用 `data/learning.sqlite`，并接受旧 `LEARNING_DATABASE_PATH` 作为升级回退，以保留既有模型设置和每日额度。新会话使用独立 `agent_*` 表，不依赖账号表。旧账号、学习数据和旧账号库内的对话不自动迁移、不删除；旧用户与新归属标识之间的映射需要另行确认。更换数据库路径会使用新的运行状态和会话库。

这是后端服务化变更：旧网页和账号/学习接口已移除。升级时停止旧 Web 服务及公网代理，配置私有连通性，保留原持久卷。代码修改不代表服务器已升级。

```sh
npm test
npm run typecheck
npm run format:check
npm run build
npm run verify:public-api
```

最后一条命令保留原名称，实际验证构建后的私有 Agent API，使用模拟供应商，不调用付费模型。

文档：[API](docs/api.md)、[架构](docs/architecture.md)、[模型与调用保护](docs/production-safeguards.md)、[部署](docs/deploy.md)、[Docker](docs/deploy-docker.md)。

## Conversation-backed mistakes

The optional [question and collection protocol](docs/api.md#conversation-question-metadata) prepares complete question images during tutoring, records lightweight annotations and quietly organizes completed turns. Ruoyu Mistake owns independent collected evidence. Actual wrong-answer evidence is required; asking alone is not a mistake. Existing ordinary/high-capability model profiles are explicitly selected by configuration, with versioned analysis reuse and no deep-analysis fallback. The old explicit whole-image save remains available only when collection is disabled.
