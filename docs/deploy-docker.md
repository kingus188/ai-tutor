# Private Agent container

镜像只运行一个 Node Agent 后端，无 Next.js、Web 入口或账号模块，容器本身不保存数据：模型状态和 Agent 会话都在 `.env` 的 `DATABASE_URL` 指定的 PostgreSQL 中，图片字节在 `S3_*` 指定的对象存储桶中。Node 基础镜像需 >= 22.19。只支持运行一个容器实例。

```sh
docker build -t ai-tutor:agent .
deploy/docker/run.sh ai-tutor:agent
```

脚本读取本地 `.env`，缺少 `DATABASE_URL` 时拒绝启动，不再挂载数据卷。不会删除已有容器；升级前先按环境流程停止并移除旧容器。旧版本使用的 `ai-tutor-data`（或 `DATA_VOLUME`/`AUTH_VOLUME` 指定的）持久卷里有 SQLite 历史数据，必须保留，供迁移和冷归档使用，见 [切换手册](migration.md)。镜像中的 `/app/server/migrate.js` 是迁移工具，可用 `docker run --rm --network host --env-file .env -v <SQLite备份目录>:/backup:ro -v <报告目录>:/report ai-tutor:agent node server/migrate.js --source agent=/backup/learning.sqlite --report /report/report.json` 运行：备份只读挂载，报告写到另挂的可写目录（不可写时工具在导入前就会退出）。`--network` 与服务使用的 `NETWORK_MODE` 保持一致：`host` 网络可直接用 `.env` 中的宿主地址（如 `127.0.0.1`）；`container:<名称>` 或 bridge 网络时填写该网络内可达的数据库地址。

默认 `NETWORK_MODE=host` 适用于 Linux，使 BFF 通过宿主回环地址访问。Docker Desktop 需自行启用并验证 host networking，或使用 `NETWORK_MODE=container:<BFF容器名>` 共享网络命名空间。普通 bridge 网络中的另一个容器或宿主不能直接访问容器的回环地址，仅发布端口也无法解决。

跨主机 Ruoyu 调用可使用 `RUOYU_PORT=8788 deploy/docker/run.sh ai-tutor:agent`。脚本默认改用 bridge 网络，只发布同号兼容端口，并设置 RUOYU_COMPAT_PORT；`.env` 中配置 `RUOYU_COMPAT_HOST=0.0.0.0` 和 `RUOYU_COMPAT_ALLOWED_IPS=<BFF实际来源IP或CIDR>`。缺少白名单会拒绝启动，转发头不能绕过校验，且该端口不提供模型管理能力。

镜像不发布 Web 端口，主入口 HOST 仍不允许 0.0.0.0。原卷中的 `auth.sqlite` 和学习业务表不迁入 PostgreSQL，按冷归档处理。

容器健康检查检查内部 `/health`。`npm run verify:public-api` 用临时 PostgreSQL 库验证打包后的 Node 服务，不等同于 Docker 构建、目标机器网络或真实模型验收。

## 55.10 容器升级

1. 要保留整卷现有的 32768 上限，将部署用的 `.env` 中的 `LLM_MAX_OUTPUT_TOKENS` 从 16384 改为 32768，删除 `WORKSHEET_MAX_OUTPUT_TOKENS`。普通问答也将获得 32768 的单次输出上限。
2. 在新版本源码目录执行 `docker build -t ai-tutor:agent .`。按现有部署流程停止并移除旧容器，保留数据卷。
3. 使用更新后的 `.env` 执行 `deploy/docker/run.sh ai-tutor:agent` 重建容器，沿用原 `NAME`、`NETWORK_MODE` 和 `RUOYU_PORT` 设置。确认容器健康状态为 `healthy`。

上述步骤适用于仍使用 SQLite 的 55.10 版本。升级到 PostgreSQL 版本时，`.env` 还需要 `DATABASE_URL`，并先完成历史数据迁移。
