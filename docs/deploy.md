# Deploy the private Agent API

CI and tag releases pass the four server test reports through distinct matrix job outputs. The summary verifies file coverage and totals, and the `CI gate` job aggregates test, verify and test-summary so one stable check fails whenever any of them does not succeed; configure `CI gate` as the required status check in branch protection once a repository admin can update it. Server tests are discovered recursively under `apps/server/test` as `*.test.ts`; other test-like file names fail the shard instead of being skipped. Missing, failed or skipped tests block publication. Inspect the test summary and build logs in Actions. The release pushes the image to GHCR and omits the optional Docker build record upload to Actions artifact storage.

部署需要 Node.js >= 22.19、真实模型配置、一个 PostgreSQL 数据库（`DATABASE_URL`）和一个私有的 S3 兼容存储桶（`S3_*`）。不再部署 Next.js，不需要账号密钥、管理员密码或学习服务。

构建和发布包：

```sh
npm ci
npm run typecheck
npm test
npm run format:check
npm run build
VERIFY_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres VERIFY_S3_ENDPOINT=http://127.0.0.1:9000 npm run verify:public-api
npm run package
```

发布包只包含 `server/index.js`、迁移工具 `server/migrate.js`、标题回填工具 `server/backfill-titles.js`、环境变量模板、systemd 文件、部署说明和切换手册 `MIGRATION.md`。运行目录外保管模型密钥和数据库连接串。`deploy/ai-tutor-server.service` 示例从 `/opt/ai-tutor/.env` 读取配置，其中必须有 `DATABASE_URL`；按实际环境调整运行用户和 Node 路径后再安装。

主服务默认 `127.0.0.1:8787`；HOST 只接受 127.0.0.1、::1 或 localhost。Ruoyu BFF 使用现有 `AiTutorService:Url` 指向同网络命名空间的回环地址，或开启 `RUOYU_COMPAT_PORT` 供跨主机访问，该端口不能等于 PORT。兼容入口 HOST 默认 0.0.0.0；非回环监听必须配置 `RUOYU_COMPAT_ALLOWED_IPS`，填入实际 BFF 来源 IP/CIDR；本机调用可设 `RUOYU_COMPAT_HOST=127.0.0.1`。兼容入口不开放模型管理接口。

跨主机可直接连接来源受限的兼容入口，不再强制额外网关；跨不可信网络应配合 TLS 和防火墙。若已有代理，白名单必须匹配服务实际看到的 TCP 来源，且代理本身需限制 BFF 来源；保留 Origin/Sec-Fetch-Site 头。关闭响应缓冲、压缩和缓存，允许 8 MiB 请求，读取/发送超时至少覆盖 Ruoyu 的 175 秒间隔预算。不要公开转发主入口的模型管理接口。

## PostgreSQL

- 版本：使用 PostgreSQL 14 及以上（在 18 上验证）。为服务建独立的库和用户，该用户需要在库内建表的权限。连接串只放在运行环境的 `.env` 中。
- 表结构：服务启动时按版本自动迁移（`schema_migrations` 记录已应用的版本，迁移在一个事务里完成，并持有咨询锁）。数据库中的表结构版本比当前程序新时，服务拒绝启动，避免旧版本写坏新结构；回滚程序前要先确认表结构兼容。
- 只支持单实例：回答中锁、执行停止/恢复、每分钟限流和答疑名额都保存在进程内存，不能同时运行两个连同一数据库的服务进程。连接池最多 10 个连接。
- 配置错误立即退出：缺少 `DATABASE_URL`、不是 `postgres://` 连接串，或仍配置着旧的 `AGENT_DATABASE_PATH`/`LEARNING_DATABASE_PATH`（即使同时配置了 `DATABASE_URL`）时，服务启动即报错，不会新建或回退到 SQLite。迁移完成后从配置中删除这两项。
- 备份：按 PostgreSQL 的常规方式（如 `pg_dump` 或持续归档）备份；图片字节在对象存储中，需要一起备份（见下节）。

## 对象存储（图片）

- 由 AI Tutor 自己保存的图片（学生原图、裁剪图、模型工具产生的图片）字节写入 `S3_BUCKET`，数据库里只保存 `blob:<类型>:<sha256>` 引用。Ruoyu 共享原图（`original:<UUID>`）仍由 BFF 持有，不复制到 S3。
- 配置：`S3_ENDPOINT`（http/https，按路径风格访问，适用于 AWS S3、MinIO 及多数兼容存储）、`S3_REGION`（默认 `us-east-1`）、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`，可选 `S3_PREFIX`（以 `/` 结尾）。桶必须私有；凭据需要 `s3:GetObject`、`s3:PutObject` 和 `s3:ListBucket`（没有 ListBucket 时，AWS 对不存在的对象返回 403 而不是 404，缺图会被误报为存储故障），不需要删除权限。启动时在前缀下写入并读回一个 `health-check` 小对象，失败则拒绝启动。
- 对象键为 `<前缀>images/<归属哈希>/<sha256>`：按学生归属分开，相同字节在同一学生下只存一份。读取时只在当前请求归属的空间内查找，并校验内容哈希；其他学生的引用无法读取。
- 写入失败按退避重试 3 次，仍失败则本轮失败（503 `IMAGE_STORE_UNAVAILABLE`），不保存历史，也不会退回内联保存。学生上传的图片在调用模型前写入，失败时不调用模型；裁剪图和模型工具产生的图片在回答完成、保存时写入，此时失败会丢弃这一轮的回答，学生需要重试。读取失败同样返回 503；对象缺失或内容与引用的哈希不符返回 404 `IMAGE_NOT_FOUND`，并在日志中记录 `image store: object <sha256> is missing/corrupt`。启动检查还会读取一个不存在的对象，若返回 403（缺少 `s3:ListBucket` 权限）则拒绝启动。学生停止或离开时，进行中的存储请求随之取消。
- The service retains conversation images, including those from conversations hidden by previous versions. Preserve existing references when migrating storage.
- 备份：对桶开启版本控制或定期复制；恢复数据库时，桶中至少要有数据库引用到的对象。
- 回退：本版本写入的 `blob:` 引用和 v2 恢复日志只有本版本及以后能读。回退只能回到旧的 SQLite 版本（见下节），它本来就不读 PostgreSQL，因此不受影响；不要回退到不支持对象存储的 PostgreSQL 版本。

## 从 SQLite 升级到 PostgreSQL

旧版本把模型状态和会话保存在 SQLite（默认 `data/learning.sqlite`，Docker 卷 `ai-tutor-data`）。新版本不读取这些文件。升级采用停服切换：

1. 停止旧服务，对旧 SQLite 文件取一致性快照，加密备份并冷归档；不要删除原文件和数据卷。
2. 用发布包中的迁移工具 `server/migrate.js` 把快照中的 `agent_*` 和 `llm_*` 数据导入新的 PostgreSQL 库和对象存储，并核对迁移报告。旧账号（`auth_*`）和旧学习模块的表不导入，报告中标为“已归档、未迁移”。
3. 在 `.env` 中配置 `DATABASE_URL` 和 `S3_*`，启动新版本，验证健康检查、历史会话、追问、流式输出和取消。

完整步骤、演练、差异处理、回退和再次切换见 [切换手册](migration.md)。回滚时用旧版本和原 SQLite 文件启动；切换后在 PostgreSQL 中新产生的数据不会带回旧版本。

## 删除每日调用额度配置

服务不再有应用内的每日调用额度。升级前从 `.env` 中删除 `LLM_DAILY_CALL_LIMIT`，并删除 `LLM_MODELS` 各项中的 `dailyCalls`；仍有这些设置时服务拒绝启动并提示删除。花费上限在模型服务商处设置。数据库中旧的 `llm_daily_usage`、`llm_model_daily_usage` 表不再读写，保留不删，以便需要时回退到上一版本。

## 55.10 输出额度迁移

55.10 现有普通问答上限为 16384，整卷错题分析为 32768。新版共用 `LLM_MAX_OUTPUT_TOKENS`。保留现有全局值 16384 时，整卷上限也会降到 16384。

要保留整卷现有额度，在部署用的 `.env` 中设置 `LLM_MAX_OUTPUT_TOKENS=32768`，删除 `WORKSHEET_MAX_OUTPUT_TOKENS`，然后用新版本镜像和更新后的环境文件重建容器，沿用原数据卷和网络配置。重建后普通问答也获得 32768 的单次输出上限。单次调用显式指定的较小预算仍然生效。

## 从完整应用升级

这是移除产品层的版本，不兼容旧网页和账号/学习客户端。停止旧 Web/systemd 服务以及公网 Next/Nginx/cpolar 转发，仅启动 Agent 后端。代码交付不会自行停止或更改线上服务。

保留原数据库及持久卷，不运行删除表或数据清理。会话和模型状态按上一节迁移到 PostgreSQL。AUTH_DATABASE_PATH 不再读取，其旧账号和对话历史保留原处并冷归档，不导入。

回滚使用保存的旧版本和其原有配置/SQLite 文件（切换后的新数据不带回）。代码不删除旧业务表。验证新服务健康、完整历史追问、流式输出和取消后，再移除旧运行进程；不要仅凭构建通过判断线上可用。
