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

归属来自受信任后端而非账号模块。SQLite 以归属过滤所有列表、读取和续聊查询；完整回合使用事务与版本比较提交，并通过日志序列比较拒绝过期写者。SDK 已完成而投影失败时可重试投影，不重复生成答案。modules/problem 提供独立可选的识题和结构化解题。

`infra/llm` 负责供应商协议、模型路由、出字前自动切换、输出限制、持久化额度与无正文的调用记录。`modules/llm-admin` 是私有模型运行接口，没有账号或权限业务。`infra/db/agent.database.ts` 打开启用外键的 SQLite 连接；模型使用 llm_* 表，会话使用独立 agent_* 表，均不依赖旧账号或学习表。

`packages/shared` 保留 Agent 请求校验、会话/响应类型和模型运行类型。不存在独立前端、学生、教职、错题、作业、词汇、上传或账号模块。学习业务仍由调用方拥有，会话保存是 Agent 自身能力。

测试使用 AI SDK MockLanguageModelV4 验证输入、模型切换、取消和流边界；`verify:public-api` 额外启动打包后的服务，以模拟 OpenAI 供应商验证真实 HTTP 链路、Unicode 流、取消和重启后的额度。
