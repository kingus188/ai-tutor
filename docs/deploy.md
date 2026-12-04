# Deploy the private Agent API

部署需要 Node.js >= 22.19、真实模型配置和持久化的运行状态目录。不再部署 Next.js，不需要账号密钥、管理员密码或学习服务。

构建和发布包：

```sh
npm ci
npm run typecheck
npm test
npm run format:check
npm run build
npm run verify:public-api
npm run package
```

发布包只包含 `server/index.js`、环境变量模板、systemd 文件及部署说明。运行目录外保管模型密钥和数据库。`deploy/ai-tutor-server.service` 示例使用 `/opt/ai-tutor/.env` 和 `/opt/ai-tutor/data/learning.sqlite`；按实际环境调整运行用户和 Node 路径后再安装。

主服务默认 `127.0.0.1:8787`；HOST 只接受 127.0.0.1、::1 或 localhost。Ruoyu BFF 使用现有 `AiTutorService:Url` 指向同网络命名空间的回环地址，或开启 `RUOYU_COMPAT_PORT` 供跨主机访问，该端口不能等于 PORT。兼容入口 HOST 默认 0.0.0.0；非回环监听必须配置 `RUOYU_COMPAT_ALLOWED_IPS`，填入实际 BFF 来源 IP/CIDR；本机调用可设 `RUOYU_COMPAT_HOST=127.0.0.1`。兼容入口不开放模型管理接口。

跨主机可直接连接来源受限的兼容入口，不再强制额外网关；跨不可信网络应配合 TLS 和防火墙。若已有代理，白名单必须匹配服务实际看到的 TCP 来源，且代理本身需限制 BFF 来源；保留 Origin/Sec-Fetch-Site 头。关闭响应缓冲、压缩和缓存，允许 8 MiB 请求，读取/发送超时至少覆盖 Ruoyu 的 175 秒间隔预算。不要公开转发主入口的模型管理接口。

## 55.10 输出额度迁移

55.10 现有普通问答上限为 16384，整卷错题分析为 32768。新版共用 `LLM_MAX_OUTPUT_TOKENS`。保留现有全局值 16384 时，整卷上限也会降到 16384。

要保留整卷现有额度，在部署用的 `.env` 中设置 `LLM_MAX_OUTPUT_TOKENS=32768`，删除 `WORKSHEET_MAX_OUTPUT_TOKENS`，然后用新版本镜像和更新后的环境文件重建容器，沿用原数据卷和网络配置。重建后普通问答也获得 32768 的单次输出上限。单次调用显式指定的较小预算仍然生效。

## 从完整应用升级

这是移除产品层的版本，不兼容旧网页和账号/学习客户端。停止旧 Web/systemd 服务以及公网 Next/Nginx/cpolar 转发，仅启动 Agent 后端。代码交付不会自行停止或更改线上服务。

保留原数据库及持久卷，不运行删除表或数据清理。Agent 默认继续使用原 `data/learning.sqlite`；旧 LEARNING_DATABASE_PATH 仍作为 AGENT_DATABASE_PATH 的回退。会话保存自动创建独立的 agent_* 表，和模型状态一起备份。不需要额外数据库或账号配置。AUTH_DATABASE_PATH 不再读取，其旧账号和对话历史保留原处，不能在未确认归属映射时自动导入。显式改用新 AGENT_DATABASE_PATH 会切换模型状态和会话库。

回滚使用保存的旧版本和其原有配置/数据库。代码不迁移或删除旧业务表。验证新服务健康、完整历史追问、流式输出和取消后，再移除旧运行进程；不要仅凭构建通过判断线上可用。
