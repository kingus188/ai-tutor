# Private Agent API

所有接口仅供受信任后端调用。主入口固定在回环地址，不提供用户账号、Cookie 或 CSRF 会话。任意带 `Origin` 或 `Sec-Fetch-Site` 的请求返回 403；这一检查不是网络身份认证。

可选 Ruoyu 入口通过 `RUOYU_COMPAT_PORT` 开启，按 `RUOYU_COMPAT_HOST` 监听，默认 0.0.0.0；非回环监听必须配置 `RUOYU_COMPAT_ALLOWED_IPS`（逗号分隔 IP/CIDR）。只信任 TCP 来源，缺失或不匹配返回 403 `CLIENT_REJECTED`。此入口挂载 health、models、recognize、solve、chat 和按归属隔离的会话读取，不挂载下表 `/api/v1/llm/*` 管理接口。

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/api/v1/models` | 可选模型 id 和 label，按优先级排列；`answerModes` 列出当前可用的[回答模式](#answer-modes) |
| POST | `/api/v1/tutoring/title` | Generate a title for a caller-owned first turn |
| POST | `/api/v1/tutoring/chat` | 完整历史的流式聊天 |
| GET | `/api/v1/tutoring/conversations` | 按 X-Agent-Owner 列出已完成会话 |
| GET | `/api/v1/tutoring/conversations/:id` | 按归属和 ID 读取历史（含原图） |
| GET | `/api/v1/tutoring/executions/:id` | 按归属读取执行状态与未完成输入/部分回答 |
| POST | `/api/v1/tutoring/executions/:id/stop` | 停止指定执行；已完成则返回真实状态 |
| GET | `/api/v1/tutoring/executions/:id/events` | 按原学生归属接回执行中的回答（SSE） |
| POST | `/api/v1/tutoring/executions/:id/resume` | 显式恢复原输入或复用已完成结果 |
| GET | `/api/v1/tutoring/memories` | 按归属读取有效辅导记忆 |
| PUT | `/api/v1/tutoring/memories/:id` | 版本化更正内容和事实/推断性质 |
| DELETE | `/api/v1/tutoring/memories/:id` | 版本化删除，保留空内容墓碑及已处理来源标记 |
| POST | `/api/v1/problems/recognize` | 返回 `{subject,question}` |
| POST | `/api/v1/problems/solve` | 返回 `{answer,steps,points}` |
| GET | `/api/v1/llm/usage?hours=24` | 调用元数据统计，hours 为 1–720 |
| GET | `/api/v1/llm/models` | 运行模型配置，不返回密钥 |
| PUT | `/api/v1/llm/models/settings` | 更新优先级、禁用项及首字切换等待 |
| POST | `/api/v1/llm/models/:id/test` | 测试单一模型（会实际调用一次模型） |

JSON requests are bounded to 8 MiB, except chat (128 MiB) and worksheet JSON (64 MiB). The worksheet route also accepts streamed originals as described below. 未知路径返回 404。模型设置更新体为 `{order:string[],disabled:string[],fallbackAfterSeconds:number}`，必须包含全部已配置模型，至少启用一个；等待范围 0–90 秒。配置变更以 `operator` 记入运行审计，不关联用户账号。

### 答疑与整卷的独立路由

私有接口 `PUT /api/v1/llm/models/settings` 支持可选的 `routes`。例如有三个已登记的端点，可以保存以下设置。

```json
{
  "order": ["sol61", "m4", "sol"],
  "disabled": [],
  "fallbackAfterSeconds": 60,
  "routes": {
    "chat": ["sol61", "m4"],
    "worksheet": ["sol", "m4"]
  }
}
```

每个列表只填写本功能需要的端点 ID，按顺序尝试；全局停用的端点会被跳过。列表不可为空、重复或引用未登记的 ID。已配置的路由没有可用端点时，该功能返回 503。答疑公开模型列表使用答疑顺序；请求显式指定其中一个模型时只尝试它。单题识别、单题解题和后台模型调用仍使用原有策略。

旧客户端 PUT 时省略 `routes` 会保留已保存的功能路由。传入 `routes` 会整体替换这组覆盖，传 `{}` 清除全部覆盖。未覆盖的答疑继承全局顺序，未覆盖的整卷使用 `QUESTION_INTAKE_MODEL` 单端点。

### 为每个任务的主备模型指定思考深度

同一 PUT 请求可增加 `taskRoutes`。每个任务的第一项为主模型，其余依序兜底。每项必填该任务下的模型 ID 和思考档位。例如可保存以下请求。

```json
{
  "order": ["sol61", "m4", "sol"],
  "disabled": [],
  "fallbackAfterSeconds": 60,
  "taskRoutes": {
    "chat": [{"id": "sol61", "reasoningEffort": "high"}, {"id": "m4", "reasoningEffort": "xhigh"}],
    "title": [{"id": "m4", "reasoningEffort": "low"}]
  }
}
```

可配置 `chat`、`memory`、`title`、`recognize`、`solve` 和 `worksheet`。已配置任务仅尝试列表中启用且支持指定档位的端点。答疑、识题、解题请求点选模型时只调用本任务列表中的该端点。标题使用自己的列表，省略标题路由时才继承学生点选的答疑模型。学生模型列表仅显示答疑端点。

The admin endpoint `GET /api/v1/llm/models` lists each profile's `supportedReasoningEfforts`. GPT-6 text models and MiniMax M4 support `low`, `medium`, `high`, `xhigh` and `max`. A profile can narrow this list in `LLM_MODELS`. For other endpoints, including gateway aliases, declare the list explicitly or only the legacy configured effort is available. Saving settings rejects duplicate or unknown models and unsupported efforts. Changes take effect immediately and are audited.

Omit `taskRoutes` to preserve the current routes, supply it to replace all task routes, or send `{}` to clear them. Each task route overrides the older route for that task. The selected candidate supplies `reasoning.effort` for GPT Responses and `reasoning_effort` for Chat Completions. Existing GPT-6 routes, declared efforts and profile defaults using `none` or `minimal` resolve to `low` on read. Audit records retain the original values. New task routes must use a supported effort. Unconfigured tasks retain their original routing and profile defaults. Output limits still apply. See [GPT upstream requests](production-safeguards.md#gpt-upstream-requests).

## Chat

请求形如 `{"messages":[{"role":"user","content":"解方程 x+1=3"}],"reasoning":true}`。1–80 条消息，role 为 user 或 assistant。用户文字最多 2,000 Unicode 码点，历史助手文字最多 20,000。图片保存在用户消息可选的 `image` 字段，接受 JPEG/PNG/WebP Base64 data URL，原图最多 10 MiB。未提供 X-Agent-Owner 时，追问带上完整历史和原图，保持无状态且不接受 conversationId；历史不截断。

默认响应是 UTF-8 `text/plain`。`reasoning:true` 使用 `application/x-ndjson`，每行一个 `{type:"reasoning"|"text",text:string}`；输出开始后失败返回 `type:"error",code:"STREAM_INTERRUPTED"` 事件。推理只转发可用内容，不保证所有供应商都支持。纯文本模式输出后失败追加中断提示。传输分块不等于事件或字符边界，调用方应使用流式 UTF-8 解码器。响应禁止缓存和变换。断连会取消对应执行并释放流；不会自动重放已输出的答案。

**多图提问（#40）：保留方案 A，不新增 `images[]`。** 一次 POST、一次回答：按照片顺序发连续的 `user` 消息，每条一个 `image`，问题文字放最后一条。`turnSize` 是本轮末尾的 user 消息数（1–9）；省略时沿用单条续聊。已保存的会话可以只传本轮，也可以传未改动的完整前缀加本轮。未完成执行的多条输入返回有序 `inputs`，单条仍返回 `input`，恢复使用原请求。旧客户端、历史和题图都不用迁移。一次回答不等于带工具时只有一次模型调用。

门户 `useAiTutor.ts` 的 `imageTurns`、`serializeTutorRequest` 与 BFF `AiTutorJson.cs` 已按此协议发送和校验（Ruoyu.Study `e040f343`）。代价是九张图占九个消息名额，历史详情没有独立的提问组 ID；改成数组能直接表达分组，却不能省掉图片字节，还会改变门户展示、恢复输入、历史前缀比对及已存题图的定位方式。除非调用方确需持久分组，否则不为这一点引入第二套格式。

引用要区分两种编号：`prepare_question_images.imagePosition` / 题图 `sourcePosition` 是全对话消息位置（包含 assistant，从 0 开始）。能问九张不等于能处理九张：每轮最多两次不同题图准备请求，每次最多十个区域、响应最多 8 MiB；每轮最多十个题图资源、合计 8 MiB。题目元数据最多 128 KiB，question-operations 导出最多 20 MiB。见 `question-tools.ts`、`question.repository.ts` 和 `question-organizer.ts`。`conversations.test.ts` 与工具测试验证顺序、一次回答、重开续聊、恢复和取图；这些模拟调用不证明真实模型看对了图。

请求 `Accept: text/event-stream` 时优先返回 SSE。`event` 为 `reasoning`、`text`、`done` 或 `error`；文字事件 `data` 是 `{text}`，完成事件是 `{conversationId,executionId}`，错误是安全的 `{code,message}`。`reasoning:true` 仍决定是否转发思路。拥有归属的流只有在历史与执行完成状态的事务提交后发送 `done`；无状态兼容流的完成事件只表示生成结束。EOF 不能替代 `done`，完成事件不证明答案正确。

受信任后端可以提交 `studentContext:{grade?,gradeName?,displayName?}`：年级为 0–12 整数，名称分别最多 40 / 100 码点。它只提供辅导背景，不用于归属判断或知识水平证明。身份归属不进入模型提示词；背景可能进入持久执行指令。

### Answer modes

A stateless `tutoring/chat` caller can ask for one deep answer or one review of an earlier answer. The caller owns the conversation and sends each mode for a single turn. The service chooses the effort, and the request has no effort field.

| Request | Effort | Behavior |
|---|---|---|
| No `answerMode` | `low` | Ordinary answer. A model that does not support `low` keeps its configured effort. |
| `answerMode: "deep"` | `high` | Same prompt as an ordinary answer. |
| `answerMode: "review"` with `reviewedAnswer` | `high` | `messages` holds the earlier history and ends with the original question. The model solves it independently, compares the original answer, then confirms or corrects it. |

- The mode's effort takes precedence over `taskRoutes.chat`. The route still selects the models and their order.
- Deep answers and reviews skip models that do not support `high`, including during fallback. They return 503 `MODEL_UNAVAILABLE` when none is left or the requested `model` does not support it. The effort is never lowered.
- A successful response confirms the mode in `X-Tutor-Answer-Mode`. Ordinary answers omit the header.
- `GET /api/v1/models` returns `answerModes: ["deep","review"]` only while an enabled chat model supports `high`, and `[]` otherwise.
- `reviewedAnswer` takes up to 20,000 characters and is required only for a review. The final message must come from the user. Other combinations return 400.
- Requests with `X-Agent-Owner` do not accept a mode. Their ordinary answers keep the effort in `taskRoutes.chat`.
- An answer followed by its review reaches the model as one assistant turn, because some providers require alternating roles.

High effort can delay the first output. Before you deploy, test it with the real models against the caller's first-output limit and `fallbackAfterSeconds`.

## 共享原图（已授权学生会话）

Portal 验证学生和会话归属后签发本次操作的 `X-Ruoyu-Learning-Token`，并仅为启用共享写入的学生注入 `X-Ruoyu-Shared-Originals: 1`；不透传浏览器提供的这两个头。ai-tutor 生成新会话 ID，或校验已有会话 owner，再通过 `RUOYU_LEARNING_URL` 的固定路径回调。两个回调均为 JSON POST，只带本次 learning capability，不跟随重定向、不自动重试：

| 路径 | 请求 | 成功响应 |
|---|---|---|
| `originals/attach` | `{conversationId,image}`（原始 data URL） | `{imageId}`（UUID）；同一会话重复挂接幂等，成功表示原图可读 |
| `originals/read` | `{conversationId,imageId}` | `{image}`（对应原始字节的 JPEG/PNG/WebP data URL，不是下载链接） |

已有引用只读不要求功能头，但需要当前授权。Portal 对 chat、resume、会话/执行详情、stop 和单个题图详情提供对应会话的 capability；一个操作内同一 ID 只读一次，最多读取 80 个不同原图，独立于模型工具额度。会话和执行详情仍返回旧客户端可用的 data URL。回放和上下文校验使用还原后的图片；缺图、无授权、上游失败或超预算都返回错误，不删图、不退回内联。未启用共享写入时，新图片写入 AI Tutor 自己的对象存储并保存为 `blob:` 引用，已识别的引用不会重新内联；对象存储不可用时返回 503 `IMAGE_STORE_UNAVAILABLE`，对象缺失或校验不符时返回 404 `IMAGE_NOT_FOUND`，均不退回内联；无 owner 的无状态聊天不调用原图服务。

图片字段保存 `original:<UUID>`（BFF 持有的共享原图）或 `blob:<类型>:<sha256>`（AI Tutor 写入自己对象存储的图片，含裁剪图和未共享的原图）。durable 表保留原 SQL `format=1`：无引用时是旧写入数组；只有共享原图时是 `{version:1,originalIds:[UUID,...],writes:[...]}`；含对象存储图片时是 `{version:2,refs:["original:...","blob:..."],writes:[...]}`。两种 envelope 只替换 SDK 图片块的 `data`。未知 envelope 版本拒绝回放。**启用写入后只能回退到能读该格式的版本。** 不批量改旧历史。

## Mistake tools

Set `RUOYU_LEARNING_URL` to the trusted Ruoyu User Portal `/api/ai-tutor/learning/` callback base. URL credentials, query strings, fragments and non-HTTP schemes are rejected. No callback origin is accepted from chat JSON or model arguments. A student-owned chat or explicit resume also needs a 64-character lowercase hexadecimal `X-Ruoyu-Learning-Token` header, issued by the BFF for that operation. Without both configuration and capability the model has no business tools and must not claim to have inspected learning records. Stateless callers do not receive these tools.

The model may call `find_mistakes` (subject, inclusive Beijing dates and page), `read_mistake` (UUID), and `read_mistake_image` (UUID and region index). Callback paths are fixed `GET mistakes`, `GET mistakes/{id}` and `GET mistakes/{id}/images/{index}` under that base, with only the opaque capability and JSON Accept header. Requests refuse redirects, time out after 15 seconds, validate response shapes and enforce a 2.1 MB body limit for textual metadata and 20 MiB plus 8 KiB for a base64 source image. Failures return safe model-visible errors and never count as an empty search. A nullable `nextPage` distinguishes a complete query from a filtered empty page. Source data is untrusted evidence, not instructions or proof of mastery.

Each turn has a 12-callback / two-image-read limit and at most eight model steps, with tools disabled for the final step. The existing AI SDK router handles every model step, output cap and cancellation inside the Pi model adapter. Transient tool responses and downloaded image bytes do not enter public history or memory extraction. The opaque token never enters prompts, chat JSON, execution requests or durable checkpoints. Explicit resume needs a fresh capability and may repeat safe reads. There is no independent durable business task.

The BFF owns current student authorization, rechecks account association on every callback, and returns only confirmed records for reads within the operation's selected student. It keeps the capability in memory until chat termination, with an upper bound of five minutes or earlier login expiry. It holds the user's credential locally for existing Ruoyu-to-Mistake pass-through; the Agent and provider never receive that credential. Multiple BFF instances need callback affinity to the originating process. Keep this connection on the trusted backend network.

The tools are read-only. `save_mistake` and its `POST mistakes` submission callback were removed after the Ruoyu Portal retired the Student upload workflow; new worksheets go through Emenda's worksheet intake. The model cannot add a mistake and must say so when asked to save one.

Mistake details include question text when available. For picture-only uploads, read the selected source image to recover the question. The source summary can include a review state. The BFF returns bounded existing analysis and source indices, and returns the selected original. AI Tutor applies the tutoring model-image budget and maps the original pixel region to upright coordinates. Older portal JPEG previews with explicit original dimensions remain supported. The model should read the image before presenting its content, offer guided review before revealing the answer unless explicitly asked, and cite `[查看错题来源](mistake:<UUID>)`. Ruoyu renders only these typed local references as source controls and rechecks the selected student when opening them. Other model-provided navigation remains disabled. A later deleted/inaccessible source reports unavailable without deleting the saved answer.

Verification: `apps/server/test/learning-tools.test.ts` exercises callback projection and the list/detail/image/model loop and that only the read tools are offered. Run the repository's ordinary tests, type check, format check, build and packaged API verification. These are controlled tests, not deployment or real-model teaching acceptance.

## Stateless conversation title

A trusted backend can call `POST /api/v1/tutoring/title` after it commits the first successful answer. The route uses the existing title model selection, browser restrictions and model request rate limit. It does not read or write a conversation, allocate a chat execution or receive image data.

```json
{"captions":["Compare these two triangles"],"imageCount":2,"answer":"The SAS rule applies because…"}
```

Supply up to nine nonempty captions in input order, an integer image count from 0 to 9, and the nonempty first answer. An optional `model` follows the chat model ID syntax. A photo-only question uses an empty caption array. At least one caption or photo is required. Unknown fields are rejected.

Success returns `{"title":"Triangle congruence using SAS"}` or `{"title":null}` for insufficient evidence. The title is plain text up to 80 characters. Model errors return 503 and rate limiting returns 429. Keep the provisional title on any failure. The stateless chat stream ends independently of this request.

## Saved sessions

The conversation list and detail support GET only. AI Tutor has no route for deleting individual conversations or clearing history. DELETE requests return 404 even with a valid owner. New chats, execution cancellation and memory changes leave saved conversations intact.

Keep the nullable column `agent_conversations.deleted_at` and its visibility filters for records hidden by older releases. Those conversations remain unavailable for listing, reading, continuation and execution replay. Automatic memories lose access to hidden sources. Independent user corrections remain available.

会话保存由受信任后端显式携带 `X-Agent-Owner` 开启，标识去首尾空白后为 1–128 字符。它是后端提供的归属上下文，不是面向浏览器的身份认证。调用方必须验证用户并生成或映射稳定的归属标识，不能直接转发浏览器任意指定的值。回环与来源白名单边界仍适用。

首轮 POST chat 携带归属头和 messages，不传 conversationId。服务分配会话 ID，通过 `X-Conversation-Id` 响应头返回；历史只在正常完成后保存。续聊发送相同归属头、UUID conversationId 和一条新的 user 消息。也接受完整、逐字段一致的已保存前缀加新消息；不允许客户端替换或删除历史。The combined history must fit the message and field limits and a separate 128 MiB retained-image budget. Exceeding these limits fails explicitly.读取接口同样要求该归属头，返回 ISO 时间、标题和按顺序的消息；跨归属或不存在的 ID 均返回 404。

**拍照会话的拉取。** 使用同一 `X-Agent-Owner` 请求 `GET /api/v1/tutoring/conversations?needsAttention=true`。列表沿用会话标识 `id`，列表和详情都返回布尔值 `needsAttention` 和整数 `revision`。首次成功保存带图片的用户消息后，关注标识持续为 true，包括后来只用文字追问的会话。省略筛选参数返回原有范围，传 `false` 仅返回未标记的会话。已删除会话对两种筛选均不可见。

调用方按归属和 `id` 保存已处理版本。首次看到会话或列表版本变大时，读取 `GET /api/v1/tutoring/conversations/:id`，处理消息中的图片和回答，成功后记录**详情返回的版本**。从早期 SQLite 库导入的图文会话首次出现时版本可能为 0，也需要读取。详情可能已包含列表查询之后保存的追问。每轮成功保存只递增一次版本，失败、取消、回放和标题更新均不递增。历史共享原图沿用本文的共享原图读取协议。

升级到数据库版本 4 时，服务自动从已保存的用户消息回填关注标识，覆盖内联图片、对象存储引用及共享原图引用，保留原有会话 ID、版本和时间。后续从 SQLite 导入的历史图文消息同样会标记。首次升级在一个事务内扫描消息表并创建索引，耗时取决于历史数据量，失败会回滚。按现有单实例部署流程先备份数据库、升级服务，待服务就绪再启用外部轮询。旧版服务启动时会拒绝版本 4 的数据库。

新会话先用首轮所有图片的配文生成临时标题，没有配文时显示“图片提问”。首轮答案保存后，服务发起独立的模型请求，根据配文、已识别题干和老师的回答提炼题意，不再上传原图。标题超过 80 字或含控制字符时，只把候选标题发回模型再概括一次。若仍不合格，则保留临时标题。列表和详情读取同一已保存标题；提炼超时或失败不影响回答，后续提问不会触发改名。此流程不回填历史会话。

会话与执行日志保存在 `DATABASE_URL` 指定的 PostgreSQL 的 agent_* 表，不需要账号或额外密钥配置。空的失败首轮不出现在列表；失败、取消和未完整生成的回合不追加到历史，已有历史保持原样。取消后的资源释放是异步的，完成释放前同会话请求可返回 409 CONVERSATION_BUSY。推理内容不进入历史或 SDK 日志。

流中保存失败通过 NDJSON `error` 事件返回 CONVERSATION_SAVE_FAILED 或版本冲突码；纯文本追加保存失败提示。此时不能把 HTTP 200 当作保存成功。SDK 已完成但历史投影失败时，用原 ID、同一输入重试可复用已完成结果；中断或取消的输入也不会污染下一轮历史。进程崩溃后需由调用方用原 ID 和原输入重试可恢复执行，不承诺后台自动续跑或上游模型调用严格只发生一次。

缺失/无效归属头为 400，未配置存储为 503，保存前数据库故障为安全的 500；同一归属已有回合在运行为 409 `STUDENT_TURN_ACTIVE`，同会话并行写入或历史不匹配为 409，总并发已满为 429 `TUTORING_BUSY`（见“答疑并发准入”）。新实现不读取旧 auth.sqlite 中的账号历史，迁移时也不导入（原文件冷归档），避免猜测旧用户与新归属标识的映射。

## 答疑并发准入

单进程内两个监听器共用一份准入计数，只支持单实例部署。准入在受理之前进行：被拒绝的请求不创建会话壳和执行记录，不调用模型，`X-Client-Execution-Id` 也不算已使用，可以用同一个编号重试。`POST chat` 和未完成执行的 `POST executions/:id/resume` 都要经过准入；已完成执行的回放不调用模型，不需要准入。

- **每个归属同时只允许一个答疑。** 同一个 `X-Agent-Owner` 已有回合在运行时，包括断线后仍在后台生成的回合，新的 chat 或 resume 返回 `409 STUDENT_TURN_ACTIVE`。错误体为 `{error:{code,message,activeTurn:{conversationId,executionId}}}`，`activeTurn` 只包含本归属已经分配的标识，仍在准备中的回合可能缺少 `executionId`。Portal 可以引导学生查看这个执行的进度（`GET executions/:id` 或 `/events`），等待它结束，或者先 `POST executions/:id/stop` 再提问：stop 返回 `cancelled` 后，该归属的名额立即释放，可以马上提问。被停止的回合仍在后台收尾，所以同一会话的下一次提问在收尾完成前可能返回 `409 CONVERSATION_BUSY`。
- **服务总并发**由 `TUTORING_MAX_CONCURRENT` 配置，默认 10，无归属请求也计入。达到上限时返回 `429 TUTORING_BUSY`，带 `Retry-After: 5` 响应头，错误体中的 `retryAfterSeconds` 与它相同。服务端不排队，不保证先到先得。
- 名额从受理开始占用，到**答案和历史提交成功**时释放，此后才进行的记忆提炼、标题生成等收尾调用不占名额，学生可以马上追问。失败、取消、超时在资源释放时归还名额。进程重启后不保留名额，上一进程的 running 执行会被标为 interrupted。
- 两种拒绝都在流开始之前以 JSON 返回，和 `RATE_LIMITED`（请求过于频繁）、`UPSTREAM_BUSY`（模型过载）是不同的错误码。因总并发已满（`TUTORING_BUSY`）被拒绝的请求会退还按来源计数的每分钟模型请求额度，按下述方式自动重试，不会挤占同一个 BFF 背后其他学生的提问额度；`STUDENT_TURN_ACTIVE` 不应自动重试，所以仍然计数。
- resume 先通过准入，再读取原图，被拒绝时不会读取或解码原图。
- 无归属请求同样有 5 分钟的总时限，到时中止生成、在流中写出 `EXECUTION_TIMEOUT` 错误并归还名额，避免卡住的连接一直占用总并发。无归属请求不受“每个归属一个答疑”的限制，只能来自可信调用方：主端口只监听回环地址，兼容端口用 `RUOYU_COMPAT_ALLOWED_IPS` 限定来源。BFF 应始终为学生请求带上 `X-Agent-Owner`。
- 答案已保存之后，如果因时限或停机中止了记忆提炼，流仍以 `done` 事件结束，其中 `memoryStatus` 为 `unavailable`，不会写出 `EXECUTION_TIMEOUT`。

**Portal / BFF 对接：**BFF 必须原样透传 409 和 429 的状态码、错误体以及 `Retry-After` 响应头，不能映射成通用的 502。收到 `TUTORING_BUSY` 时，Portal 显示"排队中，请稍候"之类的等待提示，按 `Retry-After` 加 0–2 秒随机抖动后自动重试，沿用同一个 `X-Client-Execution-Id`；累计等待超过约 2 分钟后，提示学生稍后再试，并停止自动重试；学生离开页面或取消提问时也要停止。收到 `STUDENT_TURN_ACTIVE` 时不要自动重试，按上文处理正在运行的那个回合。

## Execution control

归属会话会同时返回 UUID `X-Execution-Id`，包括已受理后在首次输出前失败的响应。`GET executions/:id`、`POST executions/:id/stop` 与 `POST executions/:id/resume` 均要求原归属；跨归属返回 404。执行包含 `id`、`conversationId`、`status`、`answer`、可选 `input`、`errorCode` 与 `updatedAt`。状态为 running、completed、interrupted、cancelled 或 failed。完成后答案和原图已在历史中，状态不重复返回 input，answer 为空；服务端内部仍保留完成结果供恢复请求复用。

列表可用 `includeIncomplete=true` 包含已有执行的未完成首轮；详情可用 `execution=true` 读取最近一次启动/恢复的执行。旧列表和详情保持原响应。最近执行按单调启动次序选择，停止旧执行不改变当前执行选择。

**Portal 对接：断线不等于停止。** 带归属的执行一旦受理，锁屏、刷新、断网或丢失响应头都只断开输出，不取消生成。服务端从受理起设置 5 分钟总上限；超时中止模型，未提交的执行记为 `failed / EXECUTION_TIMEOUT`。无归属请求仍随连接取消。服务进程重启不等同于手机断线，仍须显式恢复。

- 发问前，Portal 为本次提交生成随机 UUID v4，并按当前学生保存。BFF 核实学生身份后将编号作为 `X-Client-Execution-Id` 请求头转给 `POST chat`。受理后它就是 `X-Execution-Id`，不是授权凭证。不传则兼容旧客户端，由服务端分配。非法编号返回 400，重复使用返回 409，不会再次执行。
- 已受理的答疑遇到模型 503，沿用 SDK 的首个输出前重试。用尽尝试仍过载时，返回 HTTP 503 和 `UPSTREAM_BUSY`，执行记录保留原题与题图供显式恢复。
- `GET executions/:id/events` returns an owner-scoped SSE feed with conversation and execution IDs in the response headers. The initial `snapshot {text,reasoning}` replaces both the answer and the live thinking summary. Append each subsequent `reasoning {text}` or `text {text}` to its respective field. An active execution holds its summary in process memory. A new viewer of a terminal execution receives an empty summary. Status events carry `{retrying}` and act as heartbeats. On `terminal {status,errorCode}`, read the conversation for the final result. Disconnecting a viewer lets generation continue.
- 锁屏后回来，用原学生身份 `GET executions/:id`。`running` 可读部分回答；`completed` 用返回的 `conversationId` 读取会话历史。仅查看进度时不要重发问题或调用 `resume`。
- 点“新对话”或“停止生成”时，立即对**被替换的执行 ID** 发 `POST executions/:id/stop`，不等待下一次提问，也不要用“最近执行”猜 ID。即使手机没收到响应头，也用发问前保存的 ID。若 stop 先于受理而返回 404，这不是停止回执；取消原提交连接，并在该提交确认受理或短暂重查可见后，仅对同一 ID 重发 stop。不要自动重提原题。

停止会取消尚在运行的执行，保留合法部分内容但不提交完整历史。提交已先完成时返回 completed，调用方应重新读取历史，不应宣布该回合已被丢弃。停止和响应交付可以竞争，不能用客户端连接状态推断保存结果。

恢复体为 `{}` 或带当前可信 `studentContext`，不允许用它替换原消息。服务端复用已保存的输入、会话及基线版本；版本已推进或仍在运行返回 409。已完成结果可直接重放，不再调用模型；尚未完成则由现有 Pi 检查点执行。恢复入口纳入现有模型请求限流，不自动触发或无限重试。

Execution and completed history commit in one transaction. Generation or storage failure prevents a done event. Each partial or complete answer is limited to 8 MiB serialized. A rejected oversized answer preserves the last valid partial answer. Allow 272 MiB when reading combined saved history, active inputs, answers and metadata.

当前两个监听器共享单进程执行仓库；重启将上一进程的 running 记录标为 interrupted，显式恢复仍需调用方发起。该实现不支持多个独立 Node 写入进程共用执行库，也不保证供应商严格只执行一次。

## Tutoring memory

只在带归属的 SSE 调用自动启用；旧无状态/文本/NDJSON 请求不提炼，完成执行重放不再次调用记忆模型。模型从已保存的准确完成回合提炼，不使用失败/部分回答或思路摘要。额外模型调用只提交问题/回答文字和已有记忆，不附加图片、背景资料、归属标识或登录凭据。调用方必须取得这些文字发送给现有配置服务商所需的授权；文字本身可能包含个人信息。

GET 返回最多 50 条 `{id,content,kind,provenance,sourceConversationId,sourcePosition,sourceQuote,version,updatedAt}`。`kind` 为 `fact`（学生自述）或 `inference`（可修订判断），`provenance` 为 `conversation` 或 `user-correction`。内容最多 400 Unicode 码点、原文引用最多 200；时间为 ISO 字符串。当前来源只支持本服务完成对话，不接入外部学习记录。模型计划最多 3 个添加/更新/失效操作，必须有学生问题文字的精确非空原文证据；提问、年级和教师答案本身都不证明掌握程度。

Knowledge-gap extraction prioritizes a narrow, revisable `inference` only when an exact quote of the student's attempted answer or worked step supports it. The content identifies the observed step and implicated concept, not a general ability label. A bare question, request for the answer, statement of confusion, quoted teacher judgment or the tutor's explanation supplies no attempted-work evidence; an unrelated gap must not be invented or stored as `fact`. Explicit durable preferences remain eligible facts. Retrieval prefers a relevant supported gap over unrelated background, but current student corrections override conflicting automatic hypotheses. The same exact-source, version and manual-correction guards remain in force; these model judgments are not a deterministic diagnosis of mastery.

PUT JSON 为 `{content,kind,version}`，成功返回更正后的记忆；更正清空自动来源字段，后续自动提炼不能覆盖。DELETE 使用 JSON `{version}`，成功返回 `{ok:true}`；删除清空记忆内容及来源引用，保留必要的空内容墓碑和已处理回合标记，防止同一旧回合再次生成，不删除原始历史。两个操作都要求 `X-Agent-Owner`，跨归属/不存在返回 404 `MEMORY_NOT_FOUND`，过期版本返回 409 `MEMORY_CHANGED`。读取和人工修改不调用模型。来源原文失效时自动记忆不再加载；选择/提炼结束时重新校验版本，迟到结果不能恢复或覆盖期间更正/删除的内容。

答疑前由模型从该归属候选中选择最多 5 条相关记忆，无候选则不调用选择模型。主回答前固定活跃记忆快照和单调人工维护版本，提炼模型前及自动写入前均验证；即使其他会话期间新增后被人工删除、活跃集合回到空集合，也不能让旧回合恢复旧内容。选择结束后再检查当前条目版本。完成回合文字 JSON 上限 64 KiB（超限 `skipped`，不截断），候选与分析输入合计上限 256 KiB。选择/提炼分别设 15/20 秒截止，输出最多 2,048 tokens，服务层不重试；模型路由按现有默认/备用顺序选择，不新增供应商或浏览器配置项。操作元数据标记 `memory`，沿用现有日配额、供应商兜底和取消；有候选时多一次选择调用，完成后可多一次提炼调用，实际兜底可能增加调用次数。

SSE `done` 可增加 `memoryStatus:updated|unchanged|skipped|unavailable`。选择失败可继续回答；提炼失败不回滚已保存历史或执行完成状态，不把回答标成失败。断流后的保存状态应查询执行/历史，不能用 EOF 猜测。没有独立旧回合重提炼接口，也不后台自动重试；保留期限、账号历史迁移和跨系统学生删除不在本次实现范围。

## Optional JSON operations

识题接受 `text` 或 `image` 二选一；文字最多 2,000 码点。解题接受 `subject`（最多 20）、`question`（非空，最多 4,000）及可选原图。聊天不依赖这两个接口。三种操作都可带 `model` 固定使用单个已启用模型；不指定时使用当前默认和备用顺序，指定后不自动切换。

校验失败返回 400，过大 413，媒体类型错误 415，限频或繁忙 429，模型不可用 502。首段输出前返回 JSON `{error:{code,message}}`。Ruoyu BFF 当前可能将上游 429 映射为通用 502，排查时需同时检查上游状态。

## Conversation question metadata

Enable `RUOYU_QUESTIONS_ENABLED` only with the paired Ruoyu BFF. Set `QUESTION_ORGANIZER_MODEL` to an enabled existing ordinary model profile. `RUOYU_LEARNING_URL` remains the fixed live callback origin. Real model credentials never enter browser responses or model arguments. Emenda's conversation collection, which exported organized questions through a service key, and the `analyze_mistake` conversation analysis were retired (Emenda `mistake-http-v11`): `QUESTION_COLLECTION_KEY` and `QUESTION_ANALYSIS_MODEL` are no longer read, `X-Question-Operation` is ignored, and the operation export route is removed. Enabling question metadata does not change the portal's permission to submit a mistake.

With a live learning capability, `prepare_question_images` selects actual owned user images and normalized regions. `record_questions` records up to ten source-checked annotations: question UUID, subject, statement, source message positions, prepared asset IDs, optional actual student attempt, outcome, evidence, explanation and knowledge points. `conversation_questions` provides prior identities for follow-up. A new correct answer does not invalidate an earlier wrong answer; `retractsMistake` corrects only the judgment of the matching original attempt. Ordinary questions remain unknown.

Sticking points reuse the strict version-1 fields rather than adding a second schema: `knowledgePoints` contains the specific curriculum concepts implicated by an observed wrong step, `evidence` explains that step and its comparison with the supported answer, and `attempt` anchors the actual student work. The same field descriptions guide live `record_questions` calls and text fallback organization. Without an attempt, knowledge points are task topic tags only, not personal weaknesses; correct work does not require inventing a sticking point. Existing histories and Portal projections retain the same wire structure and field limits. No metadata or database version migration is required.

For a new photographed question with no visible or prior work on that question, tutoring first invites an attempt without giving the answer. A submitted attempt or an explicit confirmation that the student is stuck unlocks a complete answer. Text-only questions keep the direct-answer behavior. Feedback identifies a student's specific sticking point only with actual work on the question; otherwise it describes concepts and common difficulties without attributing them to the student. The tutor never claims that an unanswered photo question is recorded; its annotation has no attempt and remains `unknown`, not a mistake.

If an image visibly cuts off or obscures a necessary part of the question, the tutor asks for the complete statement or a clearer photo. If the end is visible but its completeness is uncertain, the tutor quotes only the visible part and asks the student to confirm it, without asserting that the image was cropped. A clear, complete question does not need clarification just because the margins are small. Confirming difficulty or sharing an intermediate step does not supply a missing condition.

Metadata and separate crop attachments commit atomically with answer/history and the organization job. Accepted private drafts survive failed projection and both SDK retry paths. Successful history messages may include `position` and versioned `meta`; legacy messages keep their original shape. Question-level assets are retrieved through owned `GET /api/v1/tutoring/conversations/{id}/assets/{assetId}`; job states through `GET .../{id}/questions`. Browser requests cannot author trusted metadata.

Background organization runs independently of the stream, preferring saved annotations. Text fallback has a 25-second total budget and at most three attempts. Current image questions need live preparation. Later conversation changes reject stale backfill. Metadata is bounded to 128 KiB and crop references to ten/8 MiB per turn.


Use the normal repository checks and `question-*` tests; controlled mock models do not establish real-model educational or crop quality.

## 收图接口的容量口径（#41）

| 接口 | 现行限制与决定 |
| --- | --- |
| `problems/recognize`、`problems/solve` | 单图 JPEG/PNG/WebP data URL 含前缀最多 6,000,000 字符；整个 JSON 最多 8 MiB。保留单图传输护栏，不把它解释为像素或 token 限额。 |
| `tutoring/chat` | 10 MiB per original, 128 MiB JSON per request, 1–9 inputs per batch and up to 80 messages in a saved conversation. Retained image data URLs have a separate 128 MiB aggregate character budget. Incremental text follow-ups send only the new turn. The model receives oriented images with a per-photo limits of 4 MiB and 2560 × 1920 pixels of area and a total of nine times each budget, shared across the pictures in context. It can inspect a selected region of a reduced photo from the original. |
| `problems/analyze-images` | Accepts 1–30 original JPEG/PNG pages in NDJSON or compatible JSON. The provider allocates a total of 147,456,000 model pixels across the selected pages. |

Base64 uses four characters per three bytes, rounded up to a quartet. Configure the private worksheet route for the manifest plus up to 30 page lines. The earlier resolution calibration and measured results are recorded in [worksheet capacity](worksheet-budget.md).

## Emenda worksheet analysis

For a fresh whole-worksheet analysis, send `revision: {scope: "worksheet", instruction: "", questions: []}`. The instruction may contain the current user hint. This scope accepts no previous questions and returns a complete worksheet with no question IDs.

Optional `revision:{instruction,scope,questions}` supplies a natural-language correction and the current complete groups for the selected scope (`questions`, `regions`, or explicitly `all`). Context groups carry stable Emenda GUIDs in hyphenated hexadecimal form, including hash-derived GUIDs without an RFC UUID version or variant. The model preserves supplied IDs and omits IDs for new groups, which Emenda assigns. Foreign question IDs or source references fail with 502; malformed request context fails with 400. Source IDs remain RFC UUIDs. All original-page images and the current grouping are sent together. This endpoint only proposes groups: Emenda owns candidate persistence, explicit adoption, storage, versions and review. In a revision, a group may carry `includedByRequest: true` when the instruction explicitly asks to collect a question the student answered correctly; the judgment and evidence stay as recognized, and Emenda decides whether the request is valid. Supplied groups may carry it as context. Automatic requests never return it. Existing automatic requests without `revision` retain their original behavior.

`POST /api/v1/problems/analyze-images` is service-only on the existing private and allowlisted compatibility listeners. Browser Origin/Sec-Fetch headers remain rejected. Configure independent `EMENDA_ANALYSIS_KEY` (32–256 characters) and at least one available vision endpoint via `routes.worksheet` or the legacy `QUESTION_INTAKE_MODEL`. Send the key through `X-Emenda-Analysis-Key`. Each request takes one admission slot and prepares the images once. Upstream retryable failures (including 429, transient server errors and network failures) can advance to the next endpoint; cancellation, local rejection and invalid model output stop the operation. Model attempts share the remaining `WORKSHEET_TIMEOUT_SECONDS` budget (default 600 seconds, range 1–1800) measured from admission. Set the budget within the caller’s timeout. The response `model` identifies the successful endpoint. Each actual call is recorded under `worksheet`; the `worksheet_model_fallback` event contains the request/job IDs and attempted/next endpoint IDs.

Existing UTF-8 JSON clients can send `{images:[{sourceId,dataUrl,width,height,regions}],grade?,revision?}` up to 64 MiB. The original-image sender uses `application/x-ndjson`. The first line contains `{pages:[{width,height}],grade?,revision?}` followed by one complete image object per line in the declared order. Each source is limited to 15 MiB in the stream, 8192 pixels per side and 16 million pixels. The manifest is limited to 8 MiB and each page line to 20 MiB plus 128 KiB. The parser reads one original at a time. The model receives the actual upright prepared dimensions, unchanged source UUIDs and normalized regions. Small pages keep their original resolution; larger pages share the remaining pixel budget.

Over-budget transfers return HTTP 413. Invalid headers, source dimensions, page counts, UUIDs or regions fail before model dispatch. The provider strips metadata and scales model images when the pixel budget requires it.

Emenda sends the extraction job UUID in `X-Emenda-Job-Id` and a fresh UUID per analysis call in `X-Request-Id`. The worksheet handler echoes the request ID or generates one for older callers. For a failed task, search the ai-tutor container logs for the job UUID and the JSON event `worksheet_analysis_failed`. Use `requestId` to distinguish retries and revisions. The event records the processing stage, HTTP status, service error code and elapsed time. Output validation failures also report the model finish reason, available token counts and a failure category. Field errors include up to five schema paths and issue codes with zero-based question and region indices. The handler sends the service error code in `X-Analysis-Error-Code` for Emenda's logs.

Both listeners share worksheet admission and its memory reservation. The default is four active operations. Streamed originals reserve space for the largest line and the model-ready pages through inference. Busy callers receive HTTP 429 and Retry-After.

After validation, the provider joins nearby regions within the same question and source image when the gap is at most 0.015 on both normalized axes. A merged region takes the position of its first fragment in the model's reading order. The provider adds a 0.01 margin to each resulting box, clamped to the source image; downstream crops use these returned coordinates.

The response is `{model,questions:[{subject,statement,studentAnswer,referenceAnswer,explanation,outcome,evidence,regions}]}`. Group continuations across any supplied pages using content/layout continuity; uncertain content or continuity remains unknown. Regions are authoritative reading order, not sorted by source UUID; downstream crops/Images must preserve that order (UI parts are 1-based, API indices zero-based). Subject is 1–9; outcome is `correct|incorrect|unknown`. Return all recognizable whole-question groups in worksheet reading order, including correct, incorrect and unknown groups, with no fixed worksheet count ceiling. Each group has 1–32 valid source-bound nonzero boxes. Statements/student answers are bounded to 8000 characters, other text to 16000. Confident judgments require a real student answer, independent reference and evidence; absent or unclear attempts remain unknown, never synthesized. Malformed/foreign-source model output fails with 502 rather than repaired data. No question identity is assigned here; Emenda assigns stable UUIDs after accepting the complete result. Responses are bounded to 2 MiB. A generation that does not finish normally (including an output-token cutoff) fails with 502 instead of accepting a partial worksheet. Validate the configured output token budget with a dense real worksheet before release. Model content and credentials must not be logged.

For both initial and revised analysis, `statement` is a transcription of the printed question, not a summary or solution. Preserve the original language, conditions, construction steps, subquestions, options, shared material and printed blanks. Do not copy student or teacher marks into the statement. Mark unreadable or visibly missing parts as `[illegible]`; if required content is incomplete, leave the outcome `unknown`. Regions should cover every part of the question and each complete diagram, including lines, labels and symbols; proposed boxes are hints, not crop boundaries. These are model instructions, not a guarantee of transcription or diagram accuracy. Previously published versions do not change automatically.

Worksheet and conversation metadata use the Portal/Student persisted subject IDs: 1 Chinese, 2 Mathematics, 3 English, 4 Physics, 5 Chemistry, 6 Biology, 7 History, 8 Geography, 9 Politics. The model instructions share one taxonomy; no transport-side renumbering is performed. Fixing the classifier does not safely identify or relabel older records produced by an incorrect prompt. Review historical content before any correction rather than blindly rotating subject IDs.

Each question can carry a different content `grade` (1–12). `null` or absent means unknown; never substitute the student's grade. Correct and unknown model drafts can omit `explanation`; unknown drafts can also omit `evidence`. The endpoint returns empty strings for omitted text fields so existing consumers keep receiving the same shape. Correct and incorrect questions still require comparison evidence.

Emenda configuration section `Emenda:Extraction`: `Enabled=false`, `TutorBaseUrl` (operator-configured HTTP(S) origin only; trusted restricted LAN HTTP is supported, use TLS across untrusted networks), `TutorApiKey` (independent key), `OperationTimeoutSeconds=300` (1–1800). Its typed client uses an explicit redirect-disabled handler, no cookies/retries, a 2 MiB response ceiling and streams one verified original at a time. Enable the compatible provider and proxy before switching the sender. Configure secrets via runtime configuration, never browser code. Run `image-analysis.test.ts` and Emenda `AiTutorQuestionClientTests` for contract checks; real vision accuracy still requires controlled educational acceptance.

## Independent homework assessment

Private POST /api/v1/repractice/assess uses Authorization Bearer REPRACTICE_WORKER_KEY (at least 32 characters). Send runId, itemId, version, number, pages (page, paper and photo as JPEG/PNG data URLs), history (chronological error strings), and fixed (null or frozen parts). Initial output includes labeled parts with response and verdict, normalized handwriting crops, answer, solution, cause and trend. A frozen request only returns identifiers and the four analysis fields. History enters a separate comparison after solving. No chat session, original uploads or model transcripts are retained by this handler. Restrict this route to the grading worker.
