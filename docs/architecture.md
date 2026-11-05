# Agent service architecture

```text
Ruoyu / trusted backend
  -> private loopback HTTP API (Hono)
  -> tutoring / optional problem service
  -> Pi Harness (MemoryStorage or owner-scoped SQLite journal)
  -> AI SDK model router -> configured providers
                         -> SQLite model state and optional Agent sessions
```

`apps/server/src/app.ts` 装配 Agent 路由和请求保护；`index.ts` 只打开运行状态库、模型和 HTTP 监听器。`config.ts` 拒绝主端口的非回环监听地址。可选 Ruoyu 端口复用相同的推理实现，加入实际 TCP 来源白名单校验，并排除模型管理接口；非回环兼容监听缺少白名单时拒绝启动。

`modules/tutoring` 负责提示词、Pi Harness、会话、流式交付与取消。未携带 X-Agent-Owner 的旧请求使用 MemoryStorage 和完整历史。携带归属标识时，ConversationRepository 按归属和会话 ID 读取上下文；TutoringStorage 在同一运行库持久化 SDK 检查点。两个监听器共享同一个仓库和活动回合锁。完整历史与检查点分离，失败/取消执行不追加可见历史。

ExecutionRepository 在独立 `agent_executions` 表记录归属、原输入、部分回答、会话基线和执行状态。单调启动次序区分当前执行与旧执行的后续状态变化；完成状态随历史事务一并提交。SSE 只在提交后发出 done，保留原文本/NDJSON兼容模式。状态、停止与显式恢复复用同一归属校验和模型限流；受信任学生背景作为数据加入提示词，不充当权限声明。

执行仓库按单 Node 写入进程运行，重启标记上一进程的运行记录为中断；多监听器共享仓库不等于支持多个独立写入进程。

MemoryRepository 在独立 `agent_memories` 表存储有来源的事实/推断，`agent_memory_sources` 只保存已处理回合标记，`agent_memory_revisions` 按归属保存人工维护版本，由 SQLite 触发器与成功更正/删除原子递增。MemoryService 复用 AI SDK 模型路由，对归属 SSE 回合提供答疑前相关性选择和完成提交后的文字提炼；模型做语义判断，代码验证原文证据、归属、预算和版本。额外模型调用不附加图片、背景或归属标识；用户文字本身可能包含个人信息。用户更正条目不能被自动操作覆盖；主回答前固定快照和人工版本，提炼模型前及写入前均复核，阻断活跃集合先新增后删除又回到空集合的回退。删除留下空内容墓碑及已处理回合标记。来源失效的自动记忆不再参与回答；失败只影响记忆状态，不回滚已完成历史。配额和安全调用元数据复用现有路由，日志操作类型为 `memory`；不自动改写学习业务。

归属来自受信任后端而非账号模块。SQLite 以归属过滤所有列表、读取和续聊查询；完整回合使用事务与版本比较提交，并通过日志序列比较拒绝过期写者。SDK 已完成而投影失败时可重试投影，不重复生成答案。modules/problem 提供独立可选的识题和结构化解题。

Optional mistake tools use an operator-configured `RUOYU_LEARNING_URL` callback to Ruoyu, plus a per-operation opaque capability supplied by the BFF. The BFF retains authorization and business data ownership and validates student association on every callback. `learning-tools.ts` constrains read paths, response projections, cancellation and budgets; `mistake-writer.ts` submits an explicitly requested original from owner-authorized user messages through Student's existing intake workflow. The AI SDK tool loop runs within the Pi model adapter (at most eight model steps); final answer text and source references use the existing durable completion transaction, while tool results and capability remain transient. Explicit resume obtains a new capability and can repeat safe reads, with submission disabled to prevent duplicate writes. No new data owner or review bypass is introduced. Full contract: [Mistake tools](api.md#mistake-tools).

`infra/llm` 负责供应商协议、模型路由、出字前自动切换、输出限制、持久化额度与无正文的调用记录。`modules/llm-admin` 是私有模型运行接口，没有账号或权限业务。`infra/db/agent.database.ts` 打开启用外键的 SQLite 连接；模型使用 llm_* 表，会话使用独立 agent_* 表，均不依赖旧账号或学习表。

`packages/shared` 保留 Agent 请求校验、会话/响应类型和模型运行类型。不存在独立前端、学生、教职、错题、作业、词汇、上传或账号模块。学习业务仍由调用方拥有，会话保存是 Agent 自身能力。

测试使用 AI SDK MockLanguageModelV4 验证输入、模型切换、取消和流边界；`verify:public-api` 额外启动打包后的服务，以模拟 OpenAI 供应商验证真实 HTTP 链路、Unicode 流、取消和重启后的额度。

## Conversation-backed question evidence

QuestionRepository adds nullable message metadata, separately owned crop assets, private recoverable drafts, opaque operations and bounded background jobs in the existing SQLite store. Conversation completion owns the transaction boundary. QuestionDraft validates actual user-source references and budgets at tool acceptance. QuestionOrganizer consumes durable jobs without holding SSE open; a conversation revision fences late semantic extraction. SDK input identity is shared with draft recovery, so `/chat` retry and `/resume` retain already accepted tool work.

QuestionAnalysisService uses existing configured model routing with an explicit high-capability profile and a durable evidence/version cache. The BFF supplies authorized evidence and conditionally saves analysis in Mistake. Mistake owns collected snapshots and copied image references independently of Tutor soft-deleted history; this service never owns Student uploads or teacher decisions. The fixed service-key export and its check-only fingerprint let the collector revalidate the admitted source. [API and configuration](api.md#conversation-question-metadata) are authoritative for this optional capability.
