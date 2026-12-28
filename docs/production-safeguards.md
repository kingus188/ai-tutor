# 模型配置与请求保护

需要 Node.js >= 22.19。单模型使用 `LLM_API_KEY`、`LLM_BASE_URL`（兼容服务地址，含 `/v1`）和 `LLM_MODEL`。多模型使用 `LLM_MODELS` JSON 数组；每项包含 `id`、`model`，可选 `label`、`baseURL`、`apiKeyEnv`、`supportedReasoningEfforts` 和 `requestOverrides`。密钥只从对应环境变量读取，不持久化或返回。

默认每个客户端每分钟 30 次模型操作，单次输出最多 4,096 tokens，分别由 `LLM_REQUESTS_PER_MINUTE`、`LLM_MAX_OUTPUT_TOKENS` 配置。服务没有每日调用额度：花费上限在模型服务商处设置。旧版本的 `LLM_DAILY_CALL_LIMIT` 和模型的 `dailyCalls` 已移除，配置中仍出现时服务拒绝启动，提示删除。

普通问答和整卷错题分析共用 `LLM_MAX_OUTPUT_TOKENS`，取值为 1 到 100000 的整数。若调用方或模型级 `requestOverrides` 指定更小的输出预算，发给供应商的请求采用其中的最小值。

六类任务可以在私有模型设置的 `taskRoutes` 中分别指定主备端点及每个端点的思考档位。缺省时沿用旧规则，答疑使用 `routes.chat` 或全局已启用顺序，整卷使用 `routes.worksheet` 或 `QUESTION_INTAKE_MODEL`。配置示例和旧客户端的更新规则见 [API 文档](api.md#为每个任务的主备模型指定思考深度)。

未指定 model 的流式答疑按对应顺序执行，首选失败或首字等待超时时切换；出字后不切换，避免拼接两份答案。固定 model 只尝试该模型。默认首字切换等待 60 秒，允许通过私有模型设置接口改为 0–90 秒；0 仅在出错时切换。最后一个模型仍受调用方取消约束，调用方需设置自己的请求预算。

答疑按进程限制并发：每个 `X-Agent-Owner` 同时最多运行一个模型答疑，总数受 `TUTORING_MAX_CONCURRENT` 限制（默认 10，主端口和兼容端口共用），超出时立即返回 409 或 429，不排队，详见 `docs/api.md` 的“答疑并发准入”。这个上限只计正文回答；答案提交后的记忆提炼和标题生成等小调用不占名额，同一归属的记忆提炼按顺序执行。所以供应商侧的实际并发可能比这个上限略高，按供应商的并发和 TPM 限额设置时要留出余量。调高这个值之前，还要按带图答疑的峰值内存评估。计数在进程内存中，只支持单实例部署。

`LLM_TRUST_PROXY` 默认 false。开启后仅信任回环代理提供的合法 `X-Real-IP`；跨主机私有网关必须按实际网络来源限制访问，不能用调用方可伪造的头部做身份认证。进程内限频不跨实例共享。

模型调用记录保留最近 30 天的元数据，不记录题目、图片、回答、推理或密钥。显式启用保存的 Agent 会话另存于 agent_* 表，包含原始问题、图片、答案和执行检查点；推理内容不持久化。模型状态与会话都保存在 `DATABASE_URL` 指定的 PostgreSQL，其中的图片字节在私有 S3 兼容存储中、按学生归属分开，数据库只保存引用；旧 SQLite 文件不再读取，迁移后冷归档。不自动删除会话或迁入旧账号历史。

会话归属由受信任后端通过 X-Agent-Owner 提供，不能接受未经后端验证的浏览器指定值。读取和续聊均按归属过滤；写入有同会话锁、事务与版本检查。保存失败明确报告，不能把收到部分答案当作历史已保存。

移除了用户登录后，主入口只允许回环监听，所有入口拒绝浏览器来源头。可选 Ruoyu 入口允许非回环监听，但必须按实际 TCP 来源配置 IP/CIDR 白名单，不能通过伪造转发头获取访问。该入口不挂载模型设置、统计和测试接口；这些管理能力只在主入口提供。应用内限额不代替网络隔离和供应商侧账单限制。

## GPT upstream requests

Keep the configured base URL ending in `/v1` and the existing key. AI Tutor selects the protocol from the upstream `model`, independently of the profile ID and label. Numeric GPT text names such as `gpt-6.2-sol` use `POST /responses` for streaming and non-streaming calls, including worksheet and admin probes. Image, audio, realtime, transcription and speech models are excluded. MiniMax and other Chat Completions profiles continue to use `POST /chat/completions`. Use the actual GPT model name in `model` when the profile has a local alias.

Each GPT request sets `store: false` and supplies the conversation in `input`. During a tool loop the SDK replays function calls, matching outputs and available encrypted reasoning items in order. These items stay within that run. The next request does not need a stored response ID or the same gateway account. A failed GPT request follows the configured model order and never retries GPT over Chat Completions.

| Upstream model | Default effort |
| --- | --- |
| `gpt-6-luna` | `low` |
| `gpt-6.1-terra` | `medium` |
| `gpt-6.2-sol` | `medium` |
| `gpt-6.3-astra` | `high` |

For [stateless tutoring chat](api.md#reasoning-effort), the requested effort defaults to `low` and overrides the task effort on models that support it. The selected task's effort otherwise takes precedence over `requestOverrides.reasoning.effort`, then legacy `requestOverrides.reasoning_effort`, then the model default. Other GPT-6 text names default to `medium`. The Responses adapter accepts `parallel_tool_calls` and `service_tier` and uses the smallest positive token budget across the application limits and `max_tokens`, `max_completion_tokens` and `max_output_tokens`. It sends only `max_output_tokens`. Other raw overrides, including `temperature`, `top_p`, `stream_options`, `store` and `previous_response_id`, are ignored for GPT.

Before enforcing Responses-only routing at the gateway, verify each deployed client with a text follow-up, an image, a streaming tool call and a non-streaming task. Check the gateway log for GPT traffic still using Chat Completions. Test upstream failover with synthetic inputs, including replay of encrypted items between accounts.

## 混合负载与容量估算

单进程默认有 4 个整卷分析名额和 10 个模型答疑名额，两类独立计数。在部署环境中显式设置正整数 `WORKSHEET_MAX_CONCURRENT` 或 `TUTORING_MAX_CONCURRENT` 可分别覆盖这两个默认值。用新配置启动后，可在日志的 `Admission limits` 行核对生效值。整卷另共享 64 MiB 在途额度。对于大小相同的完整 JSON 卷，若每份预留 B MiB，能同时容纳的份数最多为 `min(WORKSHEET_MAX_CONCURRENT, floor(64 / B))`。NDJSON 原图逐页读取，按已保留的模型图片和正在读取的行占用额度。答疑的 128 MiB 是每个 HTTP 请求的上限，聊天请求在取得答疑名额前就会解析。单题识别、解题、后台标题与记忆等也可以并行，进程没有覆盖所有路径的统一并发闸门。

### 本地混合测试

2026-12-05，Windows、Node 26.13.0，使用打包后的服务和真实 HTTP，当时的配置为 2 份整卷、10 路答疑。每档使用新的服务进程，启动 RSS 为 188–189 MiB。客户端、临时 PostgreSQL 协议数据库（PGlite）、对象存储替身和模型替身均在服务进程外。模型在接收完整请求后等待 3 秒再返回，使请求重叠。答疑走无会话的正文流式接口，带图时每路携带同一张 385,125 字节 JPEG。整卷由 `scripts/worksheet-fixture.py` 生成，均为 30 页、JPEG 质量 85。表中峰值取操作系统记录的服务进程生命周期最高 RSS。

| 同时提交的整卷 | 同时提交的答疑 | 观察到的最多在途模型调用 | 峰值 RSS | HTTP 结果 |
| --- | --- | ---: | ---: | --- |
| 0 | 10 路文字 | 10 | 201 MiB | 10 成功 |
| 2 × 14.66 MiB JSON | 0 | 2 | 458 MiB | 2 成功 |
| 2 × 14.66 MiB JSON | 10 路文字 | 12 | 466 MiB | 12 成功 |
| 2 × 14.66 MiB JSON | 10 路带图 | 12 | 486 MiB | 12 成功 |
| 同一批图，2 份 NDJSON | 10 路带图 | 12 | 478 MiB | 12 成功 |
| 2 × 50.34 MiB JSON | 10 路带图 | 11 | 686 MiB | 11 成功，1 份整卷返回 429 |

最后两档说明为什么要同时记录请求构成和大小。一次大卷可以比两份小卷占用更多内存。每档仅测一次，短回答、单图答疑和模拟上游未覆盖真实会话历史、慢客户端或后台任务。若给内存预算留出 25% 余量，仅以上述最大实测峰值推算，测试实例供服务使用的预算约需 `686.4 / 0.75 ≈ 915 MiB`。实际容量取决于目标机器上重复运行的混合峰值和延迟。

### 在测试实例上采样

要看“同时做几份卷、回答几个问题时，服务用了多少内存和 CPU”，只需设置一项。测试环境部署含采样功能的版本后，按部署方式操作：

| 部署方式 | 在哪里开启 | 在哪里看 |
| --- | --- | --- |
| Docker | 在部署用的 `.env` 加一行 `CAPACITY_LOG_SECONDS=600`，按原部署参数用新配置重建测试容器 | 执行下面的 `docker logs` 命令 |
| systemd | 在 `/opt/ai-tutor/.env` 加同一行，然后执行 `sudo systemctl restart ai-tutor-server` | 执行下面的 `journalctl` 命令 |

600 表示从进程启动起记录 10 分钟。保持原来的并发设置，在这 10 分钟内用测试账号提交请求即可。每秒约一行，到时自动停写，服务继续运行。默认值是 0；恢复为 0 可以让下次启动也关闭采样。

```sh
docker logs -f ai-tutor 2>&1 | grep --line-buffered '"event":"capacity_sample"'
# 使用 systemd 部署时
journalctl -fu ai-tutor-server -o cat | grep --line-buffered '"event":"capacity_sample"'
```

先读四个字段。比如一行里出现 `"worksheetActive":1,"tutoringActive":5,"rssMiB":420,"cpuPercent":75`（示意），表示采样时有 1 份整卷、5 路答疑，服务进程占用 420 MiB 内存，两次采样之间平均使用了 0.75 个 CPU 核。首行的 CPU 为 `null`，从第二行起有读数。100% 表示用满一个核，多线程工作时可以超过 100%。这里测的是 AI Tutor 进程，远端模型推理消耗的 CPU 在模型服务商一侧。

想先做一个对照，可先空闲 10 秒，接着只发一份常见大小的卷子，再用同样大小的卷子叠加几个不同学生的答疑。对照每一档的 `rssMiB`、`cpuPercent` 和请求耗时。需要排查尖峰时再看 `processPeakRssBytes`，它是进程自启动以来的内存最高值，可能来自更早的一次请求。其他字段中，`worksheetReservedBytes` 是整卷预留字节数，`providerActive` 是各功能已发起且尚未结束的模型调用数，与两类业务计数有重叠。

复测时先记录空闲基线，再固定同一批卷和聊天图片，分别试 0、1、2 份整卷，各叠加 1、5、10 路答疑。有归属的答疑使用不同测试学生。每档新起进程或单独记录该档时间窗，并复跑带长历史、多图和大卷的实际业务组合。用各档峰值、端到端耗时和 429 错误码确定可持续的组合。容器部署同时读取容器内存峰值和实际限额，数据库等同机进程的内存另算。
