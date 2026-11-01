# AI Tutor Agent API

专注 Agent 执行的私有后端：接收文字、图片和完整对话，使用 Pi Harness 调用模型并流式返回答案。Ruoyu.Study 或其他受信任调用方负责用户认证、界面、业务数据与历史记录。

保留聊天、题目识别、结构化解题、多模型选择与自动切换、调用限额、运行统计、取消与资源释放。不再提供独立网页、账号体系、学习业务或服务端历史对话。

## 本地运行

需要 Node.js >= 22.19。运行配置只需模型凭据，不再需要账号密钥或管理员密码。

```sh
npm ci
cp .env.example .env
# 在运行环境或 .env 中设置真实 LLM_API_KEY
npm run dev
```

主入口默认监听 `127.0.0.1:8787`，`HOST` 只接受回环地址。无用户登录的 Agent API 仅供受信任后端调用，拒绝包含 `Origin` 或 `Sec-Fetch-Site` 的请求。跨主机可使用来源受限的 Ruoyu 入口，不能无保护地转发到公网。

## Ruoyu 接入

Ruoyu 的接口和请求格式保持不变。将其现有 `AiTutorService:Url` / `AI_TUTOR_URL` 指向本服务的受限地址，不追加 `/api/v1`。`RUOYU_COMPAT_PORT` 可配置额外的 BFF 入口：`RUOYU_COMPAT_HOST` 默认 0.0.0.0，启用非回环监听时必须用 `RUOYU_COMPAT_ALLOWED_IPS` 指定调用方 IP 或 CIDR；本机调用可设 `RUOYU_COMPAT_HOST=127.0.0.1`。白名单按实际 TCP 来源校验，不信任转发头。此入口仅提供推理、模型列表和健康检查，不提供模型管理接口。

每次聊天提交完整 `messages`（含历史原图），不使用 `conversationId`。不保存题目、图片、答案或推理内容。Pi Harness 仅维护当前请求的内存执行状态；服务重启不恢复已中断的请求。

## 运行状态与升级

`AGENT_DATABASE_PATH` 只用于模型顺序、额度和调用元数据。默认沿用 `data/learning.sqlite`，并接受旧 `LEARNING_DATABASE_PATH` 作为升级回退，以保留既有模型设置和每日额度。旧账号、学习和对话数据不迁移、不删除，也不再提供访问接口。更换数据库路径会使用新的运行状态。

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
