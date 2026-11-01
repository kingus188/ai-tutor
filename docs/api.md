# Private Agent API

所有接口仅供受信任后端调用。主入口固定在回环地址，不提供用户账号、Cookie 或 CSRF 会话。任意带 `Origin` 或 `Sec-Fetch-Site` 的请求返回 403；这一检查不是网络身份认证。

可选 Ruoyu 入口通过 `RUOYU_COMPAT_PORT` 开启，按 `RUOYU_COMPAT_HOST` 监听，默认 0.0.0.0；非回环监听必须配置 `RUOYU_COMPAT_ALLOWED_IPS`（逗号分隔 IP/CIDR）。只信任 TCP 来源，缺失或不匹配返回 403 `CLIENT_REJECTED`。此入口挂载 health、models、recognize、solve、chat 和按归属隔离的会话读取，不挂载下表 `/api/v1/llm/*` 管理接口。

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/api/v1/models` | 可选模型 id 和 label，按优先级排列 |
| POST | `/api/v1/tutoring/chat` | 完整历史的流式聊天 |
| GET | `/api/v1/tutoring/conversations` | 按 X-Agent-Owner 列出已完成会话 |
| GET | `/api/v1/tutoring/conversations/:id` | 按归属和 ID 读取历史（含原图） |
| POST | `/api/v1/problems/recognize` | 返回 `{subject,question}` |
| POST | `/api/v1/problems/solve` | 返回 `{answer,steps,points}` |
| GET | `/api/v1/llm/usage?hours=24` | 调用元数据统计，hours 为 1–720 |
| GET | `/api/v1/llm/models` | 运行模型配置，不返回密钥 |
| PUT | `/api/v1/llm/models/settings` | 更新优先级、禁用项及首字切换等待 |
| POST | `/api/v1/llm/models/:id/test` | 测试单一模型，消耗调用额度 |

POST/PUT 使用 `Content-Type: application/json`；请求体上限 8 MiB。未知路径返回 404。模型设置更新体为 `{order:string[],disabled:string[],fallbackAfterSeconds:number}`，必须包含全部已配置模型，至少启用一个；等待范围 0–90 秒。配置变更以 `operator` 记入运行审计，不关联用户账号。

## Chat

请求形如 `{"messages":[{"role":"user","content":"解方程 x+1=3"}],"reasoning":true}`。1–80 条消息，role 为 user 或 assistant。用户文字最多 2,000 Unicode 码点，历史助手文字最多 20,000。图片保存在用户消息可选的 `image` 字段，接受 JPEG/PNG/WebP Base64 data URL，包含前缀最多 6,000,000 码点。未提供 X-Agent-Owner 时，追问带上完整历史和原图，保持无状态且不接受 conversationId；历史不截断。

默认响应是 UTF-8 `text/plain`。`reasoning:true` 使用 `application/x-ndjson`，每行一个 `{type:"reasoning"|"text",text:string}`；输出开始后失败返回 `type:"error",code:"STREAM_INTERRUPTED"` 事件。推理只转发可用内容，不保证所有供应商都支持。纯文本模式输出后失败追加中断提示。传输分块不等于事件或字符边界，调用方应使用流式 UTF-8 解码器。响应禁止缓存和变换。断连会取消对应执行并释放流；不会自动重放已输出的答案。

## Saved sessions

会话保存由受信任后端显式携带 `X-Agent-Owner` 开启，标识去首尾空白后为 1–128 字符。它是后端提供的归属上下文，不是面向浏览器的身份认证。调用方必须验证用户并生成或映射稳定的归属标识，不能直接转发浏览器任意指定的值。回环与来源白名单边界仍适用。

首轮 POST chat 携带归属头和 messages，不传 conversationId。服务分配会话 ID，通过 `X-Conversation-Id` 响应头返回；历史只在正常完成后保存。续聊发送相同归属头、UUID conversationId 和一条新的 user 消息。也接受完整、逐字段一致的已保存前缀加新消息；不允许客户端替换或删除历史。整个合并历史仍受消息数、字段长度和 8 MiB 字节限制，超限明确失败，不截断。读取接口同样要求该归属头，返回 ISO 时间、标题和按顺序的消息；跨归属或不存在的 ID 均返回 404。

会话与执行日志保存在 AGENT_DATABASE_PATH 的 agent_* 表，不需要账号或额外密钥配置。空的失败首轮不出现在列表；失败、取消和未完整生成的回合不追加到历史，已有历史保持原样。取消后的资源释放是异步的，完成释放前同会话请求可返回 409 CONVERSATION_BUSY。推理内容不进入历史或 SDK 日志。

流中保存失败通过 NDJSON `error` 事件返回 CONVERSATION_SAVE_FAILED 或版本冲突码；纯文本追加保存失败提示。此时不能把 HTTP 200 当作保存成功。SDK 已完成但历史投影失败时，用原 ID、同一输入重试可复用已完成结果；中断或取消的输入也不会污染下一轮历史。进程崩溃后需由调用方用原 ID 和原输入重试可恢复执行，不承诺后台自动续跑或上游模型调用严格只发生一次。

缺失/无效归属头为 400，未配置存储为 503，保存前数据库故障为安全的 500；同会话并行写入或历史不匹配为 409。新实现不读取或自动导入旧 auth.sqlite 中的账号历史，避免猜测旧用户与新归属标识的映射。

## Optional JSON operations

识题接受 `text` 或 `image` 二选一；文字最多 2,000 码点。解题接受 `subject`（最多 20）、`question`（非空，最多 4,000）及可选原图。聊天不依赖这两个接口。三种操作都可带 `model` 固定使用单个已启用模型；不指定时使用当前默认和备用顺序，指定后不自动切换。

校验失败返回 400，过大 413，媒体类型错误 415，限频或额度耗尽 429，模型不可用 502。首段输出前返回 JSON `{error:{code,message}}`。Ruoyu BFF 当前可能将上游 429 映射为通用 502，排查时需同时检查上游状态。
