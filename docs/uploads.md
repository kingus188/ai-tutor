# 学习图片采集

入口 `/uploads`，需要已登录账户关联学生，或具备对应学生、学科的教职权限。管理员可管理所有学生。对话解题接口保持独立，同样要求登录，完成对话及其图片保存在认证库，不进入本模块的学习图片流程。

## 数据与生命周期

图片保存到 `LEARNING_DATABASE_PATH` 指向的 SQLite，不依赖原系统的 SeaweedFS 或 PostgreSQL。默认 `data/learning.sqlite`；需要连同 `-wal` / `-shm` 按 SQLite 的一致性备份规则处理，不能在运行中只复制主文件。图片是含 MIME 的 data URL，仅接受 PNG、JPEG、WebP，每张最多 5MB，请求整体仍受 8MB 限制。页面将每批文件原始总大小限制为 5.5MB，避免 base64 编码后超限。

同一学生按原始字节 SHA-256 去重。未被任何快照引用的图片删除后释放指纹；历史来源仍引用的指纹继续保留。不同学生不共享去重记录。

`staged` → 分类 → `processing` → 错题审核或作业提交 → `completed` / `returned`。错题审核可使用 `review` 状态。处理与审核期间不可编辑图片；未消费的快照也会冻结来源。退回后可修改并再次分类，每次分类生成新的 `revision`。

学习图片页面支持批量上传、人工分类、追加、单图删除、整批删除和顺时针旋转。分类不触发 AI；错题模块负责视觉分析。管理员/教职可通过 reset 接口重置没有未消费快照的处理记录。

学习图片与错题上传使用可见的原生文件选择器，支持 Tab 聚焦、Enter 打开和清晰的键盘焦点。全局样式不隐藏普通文件输入；对话拍照入口仅在自身卡片或拍照按钮内隐藏外观，仍保留原生键盘操作。

教职操作（reset、创建快照、消费快照）始终检查教职学科授权，即使该账户同时关联该学生也不能绕过。快照记录用途归属；错题审核持有的来源只能由错题完成流程消费，通用 consume 接口不能提前解锁。错题分析失败会释放该次来源并生成可编辑的新 revision，不将失败伪记为消费成功；历史图片与去重指纹仍保留。旋转优先保留 JPEG/WebP 编码，超限时降低 JPEG 质量，发送前检查5MB限制。

## API

基础路径 `/api/v1/uploads`。集合查询返回数组。所有接口要求会话；写入要求 JSON 和 `X-Requested-With: ai-tutor`，拒绝跨站请求。

| 方法 | 路径 | 请求或用途 |
| --- | --- | --- |
| GET | `?studentId=...` | 查询有权访问的学生图片记录 |
| POST | `/` | `{studentId,subject,classification,images:string[],comments?}` |
| GET | `/:id` | 读取单批记录与当前 revision |
| POST | `/:id/classify` | `{subject,classification}`，分类为 mistake 或 homework |
| POST | `/:id/append` | `{images:string[]}` |
| PUT | `/:id/images/:imageId` | `{image:string}`，保存客户端旋转后的图片 |
| DELETE | `/:id/images/:imageId` | `{}`，删除单图，最后一张删除后移除记录 |
| DELETE | `/:id` | `{}`，移除当前上传记录，不删除历史快照 |
| POST | `/:id/reset` | `{}`，教职重置为 staged |
| POST | `/:id/snapshots` | `{revision}`，教职取得不可变快照 |
| GET | `/snapshots/:snapshotId` | 读取有权访问的不可变来源 |
| POST | `/:id/snapshots/:snapshotId/consume` | `{revision}`，条件消费，重复消费幂等 |

`UploadService.snapshot/consume` 可在学习上下文事务中嵌套调用，使用 SQLite savepoint 保持业务记录与来源交接的原子性。作业模块使用 `purpose: "homework"`，允许关联学生提交 staged/processing/completed 的作业图片，仍验证学生、学科与图片分类。公开快照写接口始终使用教职权限。

已消费快照的图片字节与 revision 永久独立于当前上传记录。数据库内删除当前上传不会破坏作业提交或错题审核的历史来源。当前迁移不导入原系统的真实学生数据、对象存储文件或运行中的处理任务。

## 运行验收

浏览器实际完成学生建档、图片上传及旋转。大照片回归样本：JPEG 原图 2,904,582 字节，旧 PNG 编码将达到 12,110,982 字节；当前旋转保持 JPEG，成功保存为 1600×2200。最终后端构建的 HTTP 验收确认：关联学生的教师仍不能重置未授权学科的图片；未消费快照阻止删除；消费后删除上传，快照仍保留原始图片字节。
