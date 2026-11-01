# Agent service architecture

```text
Ruoyu / trusted backend
  -> private loopback HTTP API (Hono)
  -> tutoring / optional problem service
  -> Pi Harness (per-request MemoryStorage)
  -> AI SDK model router -> configured providers
                         -> SQLite model settings, quotas and call metadata
```

`apps/server/src/app.ts` 装配 Agent 路由和请求保护；`index.ts` 只打开运行状态库、模型和 HTTP 监听器。`config.ts` 拒绝主端口的非回环监听地址。可选 Ruoyu 端口复用相同的推理实现，加入实际 TCP 来源白名单校验，并排除模型管理接口；非回环兼容监听缺少白名单时拒绝启动。

`modules/tutoring` 负责提示词、Pi Harness、流式交付与取消。每个请求通过 `MemoryStorage` 创建独立执行，调用方提交全部历史，不保存对话或检查点。`modules/problem` 提供可选识题和结构化解题，两者与聊天独立。

`infra/llm` 负责供应商协议、模型路由、出字前自动切换、输出限制、持久化额度与无正文的调用记录。`modules/llm-admin` 是私有模型运行接口，没有账号或权限业务。`infra/db/agent.database.ts` 只打开 SQLite 连接；各模型存储初始化自己的 `llm_*` 表。

`packages/shared` 只保留 Agent 请求校验、响应类型和模型运行类型。不存在独立前端、学生、教职、错题、作业、词汇、上传或账号模块。学习数据和持久对话由调用方拥有。

测试使用 AI SDK MockLanguageModelV4 验证输入、模型切换、取消和流边界；`verify:public-api` 额外启动打包后的服务，以模拟 OpenAI 供应商验证真实 HTTP 链路、Unicode 流、取消和重启后的额度。
