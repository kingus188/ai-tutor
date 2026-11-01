# Private Agent API

所有接口仅供受信任后端调用。主入口固定在回环地址，不提供用户账号、Cookie 或 CSRF 会话。任意带 `Origin` 或 `Sec-Fetch-Site` 的请求返回 403；这一检查不是网络身份认证。

可选 Ruoyu 入口通过 `RUOYU_COMPAT_PORT` 开启，按 `RUOYU_COMPAT_HOST` 监听，默认 0.0.0.0；非回环监听必须配置 `RUOYU_COMPAT_ALLOWED_IPS`（逗号分隔 IP/CIDR）。只信任 TCP 来源，缺失或不匹配返回 403 `CLIENT_REJECTED`。此入口仅挂载 health、models、recognize、solve 和 chat，不挂载下表 `/api/v1/llm/*` 管理接口。

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/api/v1/models` | 可选模型 id 和 label，按优先级排列 |
| POST | `/api/v1/tutoring/chat` | 完整历史的流式聊天 |
| POST | `/api/v1/problems/recognize` | 返回 `{subject,question}` |
| POST | `/api/v1/problems/solve` | 返回 `{answer,steps,points}` |
| GET | `/api/v1/llm/usage?hours=24` | 调用元数据统计，hours 为 1–720 |
| GET | `/api/v1/llm/models` | 运行模型配置，不返回密钥 |
| PUT | `/api/v1/llm/models/settings` | 更新优先级、禁用项及首字切换等待 |
| POST | `/api/v1/llm/models/:id/test` | 测试单一模型，消耗调用额度 |

POST/PUT 使用 `Content-Type: application/json`；请求体上限 8 MiB。未知路径返回 404。模型设置更新体为 `{order:string[],disabled:string[],fallbackAfterSeconds:number}`，必须包含全部已配置模型，至少启用一个；等待范围 0–90 秒。配置变更以 `operator` 记入运行审计，不关联用户账号。

## Chat

请求形如 `{"messages":[{"role":"user","content":"解方程 x+1=3"}],"reasoning":true}`。1–80 条消息，role 为 user 或 assistant。用户文字最多 2,000 Unicode 码点，历史助手文字最多 20,000。图片保存在用户消息可选的 `image` 字段，接受 JPEG/PNG/WebP Base64 data URL，包含前缀最多 6,000,000 码点。追问带上完整历史和原图；不截断历史，不接受 `conversationId`，也不返回历史记录 ID。

默认响应是 UTF-8 `text/plain`。`reasoning:true` 使用 `application/x-ndjson`，每行一个 `{type:"reasoning"|"text",text:string}`；输出开始后失败返回 `type:"error",code:"STREAM_INTERRUPTED"` 事件。推理只转发可用内容，不保证所有供应商都支持。纯文本模式输出后失败追加中断提示。传输分块不等于事件或字符边界，调用方应使用流式 UTF-8 解码器。响应禁止缓存和变换。断连会取消对应执行并释放流；不会自动重放已输出的答案。

## Optional JSON operations

识题接受 `text` 或 `image` 二选一；文字最多 2,000 码点。解题接受 `subject`（最多 20）、`question`（非空，最多 4,000）及可选原图。聊天不依赖这两个接口。三种操作都可带 `model` 固定使用单个已启用模型；不指定时使用当前默认和备用顺序，指定后不自动切换。

校验失败返回 400，过大 413，媒体类型错误 415，限频或额度耗尽 429，模型不可用 502。首段输出前返回 JSON `{error:{code,message}}`。Ruoyu BFF 当前可能将上游 429 映射为通用 502，排查时需同时检查上游状态。
