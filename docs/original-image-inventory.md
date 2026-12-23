# 迁移前盘点聊天原图

在**启用共享原图写入之前**，对 SQLite 的一致性备份运行：

```sh
node scripts/inventory-originals.mjs /path/to/pre-rollout-backup.sqlite
```

不要把正在使用 WAL 的数据库主文件单独复制出来当备份。命令只读，不使用网络，不读取或写入 OSS，不输出学生标识、会话 ID、图片摘要或图片内容。遇到无法识别的数据库或图片格式会退出失败，不能把不完整结果作为迁移依据。

- `byTable` 给出每张表图片出现次数、解码后字节总量和已清空会话对应的字节量。仅识别业务图片字段，不搜索聊天文本中的 base64。
- `originals` 对 Ruoyu 学生归属格式的会话，按**归属标识 + 原图字节 SHA-256**计算唯一数和字节量；独立部署等无法归属的图片次数在 `unmappedOccurrences` 单列。归属格式匹配不是实际学生存在或授权的证明。`decodedBytes - uniqueDecodedBytes` 是可避免的重复原图载荷，不是释放的 SQLite 文件大小。
- `derivedOccurrenceBytes` 是题图资源和草稿中的派生图片，不计入原图去重收益；`byTable` 包含这两张表以及未映射记录。这里只统计 SQLite 已有载荷，**不声称已和学生服务或 Emenda 的在线对象对账**。

`conversations.meanDecodedBytes` 是各表能归属到会话的图片载荷之和除以全部会话数（含纯文字及软删除会话）。`softDeletedByteFraction` 是其中属于软删除会话的字节比例，范围 0–1。分母为零时返回 `null`。找不到所属会话的载荷单列为 `unattributedDecodedBytes`，仍计入各表总数。以上均以解码后的图片字节计，不含 base64 膨胀、索引和空闲页，不等于 `.sqlite` 文件占用。

Only conversations hidden by earlier versions count as soft-deleted. 没有确认保留期限、是否追溯旧会话、以及学生服务和错题本的独立持有关系前，不释放图片或删除恢复日志。`VACUUM` 只能整理已释放的页，不能去重或决定哪些图片可删；不在应用启动或本盘点中执行。

## 对已有受管引用的离线转换

只处理**学生服务已经核实对象可读并已为该会话登记 `chat` 持有关系**的原图。输入是受信运维侧从学生服务对账得到的 JSON 数组：每行包含 `studentId`、`conversationId`、`imageId`、`sha256`、`mimeType`、`byteLength`。不要用客户端数据、仅凭哈希匹配的 OSS 清单，或其他会话的持有关系代替。清单包含内部标识，应限权存放，不提交到仓库。

```sh
node_modules/.bin/tsx scripts/rewrite-held-originals.mts <一致性备份> <已核实持有关系.json> <新的输出.sqlite>
```

脚本不联网、不新增持有关系、不改原备份，也不覆盖已有输出。它在临时副本中核对会话归属、长度、原图哈希以及可还原的 data URL，对有匹配的消息、执行、旧版恢复日志进行转换。题图和草稿仅在与受管原图完全相同时替换；普通裁剪图不变。区分 `matchedConversations`、`unmatchedConversations`、`changedRows` 和 `skippedJournalEnvelopes`：已有引用封装不重写，无证据的记录原样保留。含 running 执行、冲突清单或不支持的日志格式不能作为切换依据。检查输出完整性后才生成新文件。

输出是**用于恢复演练的副本**，不是在线增量迁移。不得用旧快照覆盖持续写入的线上库；真实切换必须另行授权，在停写、核对最终快照和学生持有关系后进行。切换前必须验证新服务的历史详情、图片哈希和恢复结果；保留原备份，回退服务必须理解新引用格式。物理回收不在此工具中执行。

验证：`node --test scripts/inventory-originals.test.mjs` 和 `node --import tsx --test scripts/rewrite-held-originals.test.mts`。
