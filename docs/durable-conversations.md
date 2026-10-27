# Pi durable 对话底座

对话生成使用官方 `@earendil-works/pi-durable@1.4.0`（ESM，Node.js ≥22.19）。`pi-ai` 的自定义 provider 桥接到现有 AI SDK 模型路由；默认/指定模型、备用切换、额度、调用日志与热配置沿用原实现。识别和结构化解题接口保持原来的执行路径。

## 对话、恢复与接续

1. 不传 `conversationId` 发起 `/api/v1/tutoring/chat`；保存响应头中的 `X-Conversation-Id`。接收到头不代表本轮已完成。
2. 完整成功轮次进入当前账号的历史。浏览器“历史”或 `GET /api/v1/tutoring/conversations/:id` 恢复此前问题、答案和用户图片。
3. 追问时带同一 id，只发一条新的 user 消息。服务从持久化历史恢复上下文，再通过 `Harness.root().submit()` / `submission.wait()` 运行本轮。
4. 服务进程意外终止后，用同一 id 重发尚未完成的提问（和同一模型选择）。服务复用该输入的 durable receipt 并恢复运行；已经提交的答案直接补齐业务历史，不再调用模型。原始输入只放置一次。

HTTP 协议与[现有 API](api.md)兼容，依然是 plain text 或 reasoning NDJSON，不是新的后台任务/订阅接口。恢复由下一次相同请求触发，不是启动后自动执行所有未完成会话。浏览器刷新后恢复已完成历史；未完成草稿的跨刷新保存不在当前实现中，需重新提交该提问。

恢复会重发尚未完成的模型请求，不是从上次 token 或 TCP 字节继续，可能再次消耗模型额度。客户端应丢弃旧的未完成输出，再接收新响应。显式取消、HTTP 断开及模型失败沿用现有语义：取消当前生成，不将失败轮次加入后续问题的上下文。取消后重新提交是新一次尝试。

## 存储与迁移

所有状态都在已有 `AUTH_DATABASE_PATH`（默认 `data/auth.sqlite`）中，无新增必填配置：

- `tutoring_conversations`：归属、标题、版本和时间。
- `tutoring_messages`：只含完整成功轮次，供历史列表/详情使用。
- `tutoring_durable_commits`：以 `(conversation_id, seq)` 排序的 SDK commit 日志，`format=1`。包含输入、任务、执行检查点及回答；不是第二份可独立编辑的对话真源。

存储复用 SDK 的 `MemoryStorage.prepareCommit()` 验证、查询与 ID 分配；先以同步 SQLite 语句原子写入不可变 commit，再更新内存，重开时按序回放。序号比较检测过期 writer，避免覆盖其他运行的状态。每次 HTTP 轮次拥有一个 Harness，结束后关闭 scheduler 和观察者，但不关闭共享账号数据库。

旧数据库无需批量迁移。首次接续旧会话时，已完成消息以被动 entries 导入，不会把旧问题重新提交给模型。SDK 答案与业务历史之间使用可重放投影：历史事务失败时保留原有历史；同一请求重试复用完成记录并重做投影。失败/取消的运行保留在日志中用于恢复和诊断，但下一次新输入会从完整历史重建活跃上下文。

用户身份在加载、提交前均经原有会话校验；用户删除经外键级联删除对话、消息及 durable 日志。reasoning 仅在当前响应展示，不写入任何消息、SDK partial 或 commit 日志；原题图片仍作为用户数据保存。备份和保留周期应覆盖整个账号数据库，而非只备份消息表。

## 部署边界

维持当前单 Node 服务实例部署。序号检测是防止过期提交的保护，不是多进程分布式租约；不要把同一数据库挂载给多个并行服务 writer。保留 SQLite WAL/SHM 的原有运维方式，使用在线备份或停服后复制数据库。应用回滚应使用兼容当前数据库的匹配前后端版本并保留现有数据；仅在明确需要数据恢复时使用备份，因为旧快照会丢失其后的写入。勿手工编辑 SDK 日志。

当前仅提供对话生成，没有启用 shell、文件或其他 agent tools，也没有新的公开执行入口。SDK 主版本保持精确锁定；升级需回归 commit 回放与崩溃恢复。

## 本地验证

```bash
npx tsx --test apps/server/test/durable-storage.test.ts \
  apps/server/test/durable-restart.test.ts \
  apps/server/test/conversation-persistence.test.ts \
  apps/server/test/pi-model.test.ts
npm test
npm run typecheck
npm run build
```

`durable-restart.test.ts` 使用随机测试账号和临时数据库启动全新 Node 进程：完成首轮、重启后携带图片追问、流中 `SIGKILL`，最后再次启动并恢复同一个 receipt，校验历史、输入去重和成功提交。其他测试覆盖投影失败重试、过期 writer、权限隔离、reasoning 不落库及取消清理；均使用本地模拟模型，不消耗外部模型服务。
