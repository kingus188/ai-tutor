# AI Tutor (all middle school subjects)

Students sign in and submit a question or photo → AI streams a detailed worked solution from the first reply, including the approach, each step's reasoning or calculation, and the final answer. Completed conversations and original images are saved to the account; the history button restores them for follow-up questions. Starting a new question keeps earlier saved conversations.

v0.1.2 removes encrypted solution tokens and changes the `/api/v1` contract. The native public API requires login and saves conversations on the server. Upgrade clients and the service together; see the [migration guide](docs/api.md#migration-from-v011-to-v012). The optional private Ruoyu compatibility listener has a separate stateless contract described below.

## Getting started

```bash
npm install
cp .env.example .env # 填 LLM_API_KEY、AUTH_JWT_SECRET 和首次启动管理员账号/密码
npm run dev        # 前端 http://localhost:3000，后端 http://localhost:8787
```

Run all other commands from the repository root: `npm test`, `npm run typecheck`, and `npm run build`.

需登录的 AI 接口默认每客户端 30 次/分钟、全局 1,000 次模型调用尝试/日，单次输出最多 4,096 tokens；每日计数持久化。配置、可信代理、SQLite 部署边界和学生数据待办见 [上线保护与数据管理](docs/production-safeguards.md)。可通过 `LLM_MODELS` 配置多个模型，管理员在 `/admin` 调整默认与备用模型（出字前失败或超时自动切换）并查看各模型的运行数据，见 [多模型与自动切换](docs/production-safeguards.md#多模型与自动切换)。服务端使用 `npm run format:server` 格式化，发布前自动检查测试、类型和格式。

Requires Node.js 22.19 or later (`node:sqlite` and `@earendil-works/pi-durable`). Configure a random `AUTH_JWT_SECRET` of at least 32 characters. An empty database also requires `AUTH_ADMIN_USERNAME` and `AUTH_ADMIN_PASSWORD`; the password must be 12–128 characters with uppercase, lowercase, digit and symbol. There is no default administrator password. After initialization, bootstrap credentials may be removed or left blank.

## Accounts and permissions

The QuantumZhou account/permission capabilities are integrated as a TypeScript module: `/account` provides registration, login, profile, password change, session refresh and logout; `/admin` provides user/role management, role assignment, disable/delete, password reset and unlock. On the native public listener and Next frontend, text questions, photo questions, recognition, structured solving and follow-up chat all require login and retain cookie/CSRF protection. Authentication uses HttpOnly cookies and persistent SQLite sessions; it does not store tokens in browser storage.

Chat runs use `@earendil-works/pi-durable`; completed history and durable checkpoints are saved in the existing `AUTH_DATABASE_PATH` database (`data/auth.sqlite` by default), scoped to the signed-in user. The three tutoring tables initialize automatically; no new required configuration is added. Failed or cancelled turns stay out of visible history; their execution records remain in the durable journal. Model reasoning is display-only and is never persisted. See [durable conversation recovery and continuation](docs/durable-conversations.md) for restart behavior, legacy history import and deployment boundaries. See [the account module guide](docs/auth.md) for configuration, API contracts, security policies, persistence and migration scope. Set `AUTH_COOKIE_SECURE=true` for HTTPS production. Back up the database outside versioned release directories.

## Ruoyu 学习模块

首页“学习空间”进入迁移后的学习功能；对话解题同样要求登录，完成的对话可从“历史”恢复。沿用当前 TypeScript、Hono、Next.js 与 SQLite，没有复制 .NET/Vue 服务或移动源项目。

| 模块 | 页面 | 文档 |
| --- | --- | --- |
| 学生档案、账号关联、开放学科、教师与助教 | `/learning`、`/learning/staff` | [学生与教职](docs/learning.md) |
| 学习图片、指纹去重、分类、旋转与不可变来源 | `/uploads` | [图片采集](docs/uploads.md) |
| 视觉错题分析、审核、错题本与练习追踪 | `/mistakes` | [错题](docs/mistakes.md) |
| 作业布置、提交、评分与周期打卡 | `/homework` | [作业](docs/homework.md) |
| 学习计划、词卡、复习、统计与教材录音 | `/vocabulary`、`/textbook-audio` | [词汇与录音](docs/vocabulary.md) |

配置 `LEARNING_DATABASE_PATH` 持久化学习状态和图片，默认 `data/learning.sqlite`。Docker 镜像默认将认证库与学习库都放在持久卷 `/app/data`（`auth.sqlite`、`learning.sqlite`），手动 `docker run` 也需挂载该卷。外部 Lexarbor 的词库、出题与录音接口由 `LEXARBOR_BASE_URL` 指定；未配置时返回明确的不可用错误，不生成模拟数据。

本次范围是源仓库内功能重写，不导入真实用户数据，不迁入 SignaCore、Quaestura、Doctheca、Ruoyu.Admin 等独立产品，也不保留旧微服务 URL 兼容层。

Deployment: `npm run package` creates a release package containing only compiled JS. See [docs/deploy.md](docs/deploy.md) for deployment steps.

当前服务器的固定入口为 **<https://aitutor.vip.cpolar.cn>**。对话、学习空间和账号管理沿用原有账号；换域名后需重新登录，原密码不变。登录必需与对话入库的生产升级须同时部署前后端；既有线上镜像与验收结果仍按历史记录理解。`192.168.31.5` 的 Docker + Nginx + cpolar 部署配置、线上模型、检查命令、固定域名切换及备份回滚见[cpolar 公网部署与运维](docs/deploy-cpolar.md)。

The unchanged Ruoyu.Study BFF can use a separate **private** compatibility listener: `RUOYU_COMPAT_PORT` accepts integers `0..65535`, defaults to `0` (disabled), and when enabled must differ from `PORT`. It binds only to `127.0.0.1`, requires no Bearer token or Cookie, and rejects requests containing `Origin` or any `Sec-Fetch-Site` header. Only health, model listing and the three AI operations are available. Chat sends full history including original images on every request, accepts no `conversationId`, and persists no conversations or durable checkpoints; it streams plain text by default or NDJSON with `reasoning: true`.

Point the BFF's existing `AiTutorService:Url` (or existing `AI_TUTOR_URL` mapping) at that private endpoint through same-host loopback in the same network namespace, or a controlled private reverse proxy that allowlists only the BFF source. No BFF source changes or new configuration keys are needed, but AI Tutor port configuration, the existing BFF URL and network deployment still need configuring. Never proxy this listener through public Next/Nginx routes. Docker loopback is container-local; publishing a port does not make it reachable. See the [compatibility contract](docs/api.md#ruoyu-bff-private-compatibility-listener) and [private gateway deployment](docs/deploy-docker.md#private-ruoyu-bff-compatibility-listener).

External clients: see the [tutoring API guide](docs/api.md) and [runnable Node client](examples/tutoring-client.mjs) for cookie login, recognition, solving, streamed chat, saved history and cancellation. [Single-image Docker deployment](docs/deploy-docker.md) publishes only the web port, for example `3010:3000`, with an optional build-time URL prefix.

Testing on a phone: open `http://<电脑IP>:3000` on the same local network and sign in (`AUTH_COOKIE_SECURE=false` for local HTTP). Photos use the system camera control (`<input type="file" capture>`), which can launch the camera over plain HTTP without HTTPS. If the phone cannot open the page, check whether the Mac firewall allows incoming connections to node.

## Tuning the answers

- `apps/server/src/modules/tutoring/tutor.prompt.ts`: direct-answer rules
- `apps/server/src/modules/problem/solve.prompt.ts`: structured solving

See [docs/architecture.md](docs/architecture.md) for the directory structure, module boundaries, and future extensions.
