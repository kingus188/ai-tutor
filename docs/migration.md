# SQLite → PostgreSQL/S3 切换手册

旧版本把会话、执行、恢复日志、记忆、题图和模型状态保存在 SQLite（默认 `data/learning.sqlite`，Docker 卷 `ai-tutor-data`；更早的部署还可能有单独的 learning 库、`auth.sqlite` 或 `AGENT_DATABASE_PATH`/`LEARNING_DATABASE_PATH` 指定的自定义路径）。新版本只读 PostgreSQL 和对象存储。切换采用**停服切换**，不做在线增量同步或双写。

## 迁移工具

发布包中的 `server/migrate.js`（Docker 镜像中为 `/app/server/migrate.js`）。它读取与服务相同的 `DATABASE_URL` 和 `S3_*` 环境变量：

```sh
node server/migrate.js \
  --source agent=/backup/learning.sqlite \
  --source learning=/backup/old-learning.sqlite \
  --report /secure/migration-report.json
```

- `--source <名称>=<路径>`：每个旧 SQLite 文件一项。**名称在每次运行中必须保持一致**（如 `agent`、`learning`），工具用它记录哪些行来自哪个源；换了名称会被当作新的来源。
- `--dry-run`：演练模式，完整计算报告（含对账），但不写入任何迁移数据，也不上传图片，因此 `images.verified` 只包含已存在对象的核对，`images.stored` 表示正式运行时将上传的不同对象数。启动时仍会做两项准备写入：执行数据库结构迁移（建表，包括 `agent_import_ledger`），并在对象存储中写一个 `health-check` 检查对象，与服务启动时相同。
- `--report <文件>`：报告以 `0600` 权限写入该文件（已有文件也会改为 `0600`），否则打印到标准输出。导入前先检查能否写入，不能写入时直接退出；万一最后写入失败，报告改为打印到标准输出。
- 退出码：`0` 没有差异；`2` 有需要处理的差异（见报告）；`1` 运行出错（连接、权限等），修复后直接重跑即可。

工具做的事：

1. 对每个源用 SQLite 备份接口复制一份一致性快照（包含已提交在 WAL 中的事务），之后只读这份副本，**不修改源文件**。源文件可以在只读目录中（如 Docker 只读挂载）：此时把文件连同 `-wal` 复制到临时目录再取快照（需停服，文件不再变化）。
2. 盘点每个源的所有表和行数：
   - `agent_*`/`llm_*` 中本版本使用的表：迁移。
   - `auth_*`、旧学习模块的表、旧版本自己删除过的 `agent_question_operations`/`agent_question_analyses`：标为“已归档、未迁移”（`archived`），记录行数，不导入。
   - 其他 `agent_*`/`llm_*` 表：未知表（`unknown`），作为差异报告。
3. 按会话导入：一个会话连同它的消息、执行、恢复日志、题图、题目任务、草稿和记忆来源在**一个事务**中提交，要么全部写入，要么都不写。随后导入记忆、记忆修订号、模型设置及审计和调用记录。旧版本的每日额度计数（`llm_daily_usage`、`llm_model_daily_usage`）不再使用，标为已归档、未迁移。
4. 图片：消息、执行请求、草稿、题图和恢复日志中的内联图片（data URL、无前缀的 Base64、SDK 图片块）按学生归属写入对象存储，数据库中只保存 `blob:` 引用；Ruoyu 共享原图引用（`original:<UUID>`）原样保留。题图、题目任务和草稿中的图片按该行自己的归属存放；行的归属与会话不一致时照常导入，并在报告的 `warnings` 中列出（`owner-mismatch`），不影响 `ok` 和退出码。与服务一样接受非规范的 Base64 和任意大小写的媒体类型（引用统一用小写）。转换 JSON 时只改动图片字段，超过 2^53 的整数等其他内容原样保留。不能解码的图片、格式不对的 `original:`/`blob:` 引用、无法解析或结构不符的 JSON（如截断的执行请求）作为差异（`undecodable-image`）报告，超过 2^53 的整数（服务无法读回）作为差异（`invalid-value`）报告，所在会话（或该行）不导入，已为它上传的对象计入报告的 `images.unreferenced`。
5. 对账：每个导入的会话逐条比较消息位置、角色、正文哈希和图片引用；本次新导入或更新的会话中的每个对象都从对象存储读回并校验 SHA-256（`images.stored`/`verified` 只计这些会话中的不同对象；与上次导入完全相同的会话重跑时，先读回确认它引用的对象都在（计入 `verified`），都在才跳过上传，否则重新上传）；报告给出各表的源行数和目标行数。

报告只包含表名、ID、计数和哈希，**不含学生原文**。每个源给出两个哈希：`sourceSha256` 是 `--source` 指定文件本身的哈希，可与冷归档的备份文件比对；`snapshotSha256` 是工具读取的一致性副本（含 WAL 中已提交内容）的哈希。报告和源文件都要保留。

### 三方合并与续跑

PostgreSQL 中的 `agent_import_ledger` 记录每一行导入时的内容哈希。每次运行，每一行按以下规则处理：

| 情况 | 处理 |
| --- | --- |
| 目标中没有 | 插入 |
| 导入后源中删除、目标未改动 | 删除（会话本身除外） |
| 导入后源中删除、目标改动过 | **冲突** |
| 与目标相同 | 只记录 |
| 导入后只有源变了 | 用源更新目标 |
| 导入后只有目标变了（新服务写入） | 保留目标 |
| 两边都变了，或同一 ID 是不同内容 | **冲突**：报告，该会话整体不写入 |

记忆修订号取两边较大者，目标已更大时记为保留目标；调用记录和设置审计按“来源 ID + 内容”只追加一次（旧版本清理日志后复用的 ID 视为新记录）。目标拒绝的行（唯一约束、检查约束、外键，或类型、范围不符的值，SQLite 不检查这些）作为所在会话的冲突报告，该会话整体不写入，不会中断整个导入。导入后在目标中被删除的会话（运维直接删除，或学生在新版本中清空）保持删除，即使源中又有新回合也不再导入（记为保留目标），它的记忆也不再报告为孤立。源中已删除、此前由该源导入、目标中也未改动的行（如旧版本在回退期间删掉的已完成草稿）在目标中一并删除，计入 `deleted`；目标改动过的作为冲突报告。源中的 `blob:` 引用（旧版本不会写入）必须能在对象存储中读到，否则作为差异报告。记忆、额度和日志在所有源的会话之后导入，可以引用其他源中的会话。

因此：

- **重复运行是安全的**：已导入且未变化的行不会重复写入。
- **上传中断、数据库提交失败、进程被杀**：已提交的会话保留，未提交的会话没有任何写入；修复原因后用同样的参数重跑即可接着完成。对象按内容寻址，重复上传无害。
- **向非空目标合并**（回退后再次切换）：只把源中新增或变化的内容合并进来；两边都有新回合的会话列为冲突，不会被覆盖。

## 演练（切换前）

在与生产同版本的 PostgreSQL 和对象存储（可用临时库和临时桶）上演练，并记录耗时，作为正式停服窗口的依据：

1. 从生产取 SQLite 文件的备份（见下节第 2 步的方法），复制到演练机。
2. 先 `--dry-run` 运行，检查报告：`ok`、每个源的表清单（尤其是 `archived` 和 `unknown`）、`discrepancies`。
3. 正式运行一次，再原样运行第二次：第二次的 `inserted`/`updated` 应全部为 0。
4. 用新版本连接演练库启动，抽查有图会话、已清空会话（应不可见）、追问、停止后恢复。
5. 演练“回退后再次切换”：在演练库中通过新版本产生一些新回合，再对旧 SQLite 副本追加一些回合后重跑，确认只有两边都变化的会话出现在冲突中。

## 正式切换

1. 在低峰时段通知 Portal 显示维护提示。停止旧版 AI Tutor 服务（停服前不必等待所有回答结束：未完成的执行在切换后显示为中断，学生可以显式恢复）。
2. 确认进程已退出后，对每个 SQLite 文件取一致性备份（例如 `sqlite3 learning.sqlite ".backup /backup/learning.sqlite"`），加密后冷归档；**不要删除原文件和数据卷**。`auth.sqlite` 同样备份归档，但不作为 `--source` 导入。
3. 准备空的 PostgreSQL 库和私有桶，按 [部署](deploy.md#对象存储图片) 配置 `.env` 中的 `DATABASE_URL` 和 `S3_*`，删除 `AGENT_DATABASE_PATH`/`LEARNING_DATABASE_PATH`。
4. 运行迁移工具，`--source` 指向第 2 步的备份。退出码为 `0` 才继续；为 `2` 时逐项处理报告中的差异（例如修复或确认可放弃的不可解码图片），处理后重跑。
5. Start the new version and verify health, history with images, follow-ups, streaming, stopping and resuming. Check that single and bulk conversation deletion routes are absent.
6. 撤下维护提示。保留报告、源文件和备份。

## 回退与再次切换

- 只在上线后约 1–2 天内允许回退：停止新版本，用旧版本和**原 SQLite 文件**启动。
- 回退期间，切换后产生的会话、执行和图片完整保留在 PostgreSQL/对象存储中，不删除、不覆盖；学生在旧版上暂时看不到这些内容。不提供从 PostgreSQL/对象存储导回 SQLite 的工具。
- 问题修复后再次切换：按“正式切换”重做，第 4 步对**同一个已有数据的** PostgreSQL 和桶运行，`--source` 名称与第一次相同。回退期间 SQLite 中新增的数据会合并进来；切换后两边都有新回合的会话会作为冲突列出，需要人工决定保留哪一边。

## AI 标题回填

导入后，迁入的会话仍是旧版本的临时标题（首轮配文或“图片提问”）。`server/backfill-titles.js` 为**导入清单中的每个会话**（`agent_import_ledger` 记录的全部会话，包括已清空、未完成、纯图片和已有具体标题的会话）用 AI 重新生成标题：

**回滚窗口结束后再运行。** 回填会改动会话标题，改动后的会话在重新切换时会被视为目标端已修改；如果回滚期间学生在 SQLite 中又续写了这些会话，重新切换会把它们报告为冲突。

```sh
node server/backfill-titles.js --max-calls 200 --report /secure/titles-report.json
```

- 读取与服务相同的 `.env`（模型、`DATABASE_URL`、`S3_*`），使用标题任务中优先级最高的可用模型及其思考档位，未配置标题任务时使用全局优先级最高的已启用模型。回填只尝试选定端点，调用记录与服务共用。`--max-calls` 限制本次实际调用模型的次数（默认 200，没有可命名内容的会话不调用模型），控制一次运行的花费。标题超过 80 字或含控制字符时，只将候选标题发回模型概括一次，计入本次调用预算。
- 每个会话读取首轮全部文字、已识别题干、老师的首个回答，以及对象存储中的首轮图片（Ruoyu 持有的共享原图离线无法读取，按无图处理），按 #52 的标题规则生成。结果逐会话写入 `agent_title_backfill`，同时记录规则版本（`rule_version`）：
  - `generated`：已写入新标题；
  - `fallback`：证据不足，保留原标题；模型判断无法命名时 `error_code` 为空，首轮没有任何可用内容（没有配文、回答、识别题干和可读图片，不调用模型）时为 `NO_EVIDENCE`；
  - `failed`：对象存储、模型或本机图片处理暂时不可用（`IMAGE_STORE_UNAVAILABLE`、`MODEL_UNAVAILABLE`、`IMAGE_PROCESSING_UNAVAILABLE`）、输出无效，保留原标题，`error_code` 记录原因，下次运行重试。模型服务商明确拒绝某个会话的请求内容（HTTP 400/413/415/422，如不支持其中的图片，`error_code` 为 `MODEL_REJECTED`）不算服务不可用；密钥错误、无权限、模型不存在等配置问题（401/403/404 等）按不可用处理，会让运行提前结束。带图片的请求被拒绝时，如果首轮有文字（配文、回答或识别题干），同一次处理中再只用文字请求一次（计入调用次数）。在当前规则版本下模型还没有正常回答过任何会话时，拒绝和无效输出都按不可用处理（例如模型总是用代码块包裹 JSON），避免配置问题让所有会话放弃。同一会话在当前规则版本下累计 3 次输出无效或被拒绝（中间的不可用不计入，成功即清零）时改记为 `fallback`（`error_code` 保留为 `INVALID_OUTPUT` 或 `MODEL_REJECTED`），保留原标题。
  - 导入时首轮尚未完成、之后由学生在新服务上完成的会话（首轮回答不在导入台账中），服务已写入现场生成的标题，以现场标题为准，不调用模型，记为 `fallback`，`error_code` 为 `TITLE_CHANGED`。如果现场命名失败，标题仍是临时标题（首轮配文、“图片提问”或“新对话”），照常生成。
  - 首次运行时记录每个会话当时的标题作为基准，之后只替换这个基准标题（回填自己写入的标题会成为新的基准），基准之后被其他途径改写的标题同样保留，记为 `TITLE_CHANGED`，以后的运行（包括新规则版本）不再为它调用模型。
- 首轮中无法解码、超出尺寸上限、对象存储中缺失或内容与引用不符的图片不发给模型（规则不根据看不清的图片猜测），按其余文字和图片命名；首轮的题目识别元数据无法解析时视为没有识别题干。
- 规则版本变化后重跑，旧版本的结果视为未处理，会重新生成。
- 只修改 `title`，不改变创建/更新时间、修订号、排序、删除状态或归属。已清空的会话照常写入新标题，学生侧仍不可见。
- 同一时间只允许一个回填运行（数据库中的租约），重复启动会直接报错退出。
- 中断后直接重跑：先处理从未处理过的会话，再重试失败的会话。连续 3 次模型或存储不可用时本次运行提前结束，稍后再跑。导入后在目标中被删除的会话列在报告的 `missing` 中，不需要标题。退出码 `0` 表示清单内仍存在的会话都有最终结果，`2` 表示还有失败或未处理的会话（报告的 `retry` 列出其 ID 和原因）。

### 运维核对（只输出聚合结果和会话 ID）

```sql
-- 清单中仍存在的每个会话都有当前规则版本（title-52+photos-1）的结果，且只有 generated/fallback
SELECT b.rule_version, b.status, count(*) FROM (
    SELECT DISTINCT row_key FROM agent_import_ledger WHERE table_name = 'agent_conversations'
  ) l
  JOIN agent_conversations c ON c.id = l.row_key
  LEFT JOIN agent_title_backfill b ON b.conversation_id = l.row_key
  GROUP BY b.rule_version, b.status;
-- 仍需重试或尚未处理的会话 ID 与原因
SELECT l.row_key AS conversation_id, b.rule_version, b.status, b.error_code, b.attempts
  FROM (SELECT DISTINCT row_key FROM agent_import_ledger WHERE table_name = 'agent_conversations') l
  JOIN agent_conversations c ON c.id = l.row_key
  LEFT JOIN agent_title_backfill b ON b.conversation_id = l.row_key
  WHERE b.conversation_id IS NULL OR b.rule_version <> 'title-52+photos-1'
    OR b.status IN ('failed', 'pending');
-- 已清空会话：仍存在、仍为已清空，并已有回填结果
SELECT count(*) AS cleared, count(b.conversation_id) AS with_result
  FROM (SELECT DISTINCT row_key FROM agent_import_ledger WHERE table_name = 'agent_conversations') l
  JOIN agent_conversations c ON c.id = l.row_key
  LEFT JOIN agent_title_backfill b ON b.conversation_id = c.id
    AND b.rule_version = 'title-52+photos-1' AND b.status IN ('generated', 'fallback')
  WHERE c.deleted_at IS NOT NULL;
```

排序和删除状态未变，可在回填前后各导出一次 `SELECT id, created_at, updated_at, revision, deleted_at FROM agent_conversations ORDER BY id` 的哈希进行比较（如 `psql -Atc '...' | sha256sum`）。
