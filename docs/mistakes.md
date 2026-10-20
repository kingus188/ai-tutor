# 错题学习与审核

`createMistakeRoutes(ctx: LearningContext, options: { model: LanguageModel }): Hono` 挂载在 `/api/v1/mistakes`。网页入口 `/mistakes` 使用现有登录、同源请求和部署 basePath。

## 工作流

学生或关联教职在共享上传接口上传分类为 `mistake` 的原图，然后调用 `POST /submit { uploadId }`。后端通过注入的真实 LanguageModel 多模态能力分析所有图片，要求每张图恰好属于一道题，生成题目、答案、知识点和根因。非法、缺图、重复分组或不可辨认的返回均拒绝，保留来源及失败日志，不写入部分错题。每次来源 revision 有独立不可变快照；并发提交使用五分钟数据库租约，中断后可重试。

学生可查看自己的原图、分析、审核状态、练习历史和处理日志；只有 confirmed 错题可记录练习。教职仅能审核所分配学生且自身和学生均开通的学科；管理员仍受学生学科开通约束。学生不能调用教职编辑和审核接口。

教职可手动补录、修改题目/答案/根因/知识点/年级/学科/图片区域，确认或退回，追加教师说明重新分析，最后完成整次上传审核。编辑支持 version 乐观冲突检测。来源区域不能重叠分配给不同题，拒绝记录不可修改，历史原图保留。完成审核要求该来源版本下全部题均已审核。拒绝后全部题审核结束时消费共享快照，上传恢复可编辑；用户可在图片管理中更换原图，再分类并重新提交，也可直接重新提交原图。新提交使用新 revision，不覆盖旧题或快照。

## 接口

- `GET /?studentId=&subject=&status=`：权限过滤后的错题列表。
- `GET /pending-uploads`：教职可审核的上传队列。
- `GET /uploads/:id`：该上传的可见错题详情。
- `POST /submit {uploadId}`：同步 AI 识别与分组。
- `POST / {uploadId,regions,rootCause,question?,answer?,knowledgePoints?,subject?,grade?}`：教职补录。
- `GET /:id`、`PATCH /:id`：详情及教职修改。
- `POST /:id/review {status:'confirmed'|'rejected',rootCause?,subject?,grade?}`：审核；拒绝必须填写原因。
- `POST /:id/return {reason}`：退回现存题。
- `POST /:id/reanalyze {teacherDescription?}`：依据不可变原图重新生成根因，失败保留原值。
- `POST /uploads/:id/complete {}`：完成当前 revision 的审核并消费快照。
- `GET /:id/practices`、`POST /:id/practices {isCorrect,notes?}`：练习历史及记录。
- `GET /:id/process-logs`：处理审计记录。

## 与源系统的边界

本地 SQLite 直接完成来源交接，无跨服务 Student 回调、OSS 签名 URL 或分布式队列。原服务异步重新分析 Job 查询改为同步 HTTP 结果；上传分析租约持久化，重新分析本身不使用后台工作进程。生产需要配置支持图片输入的模型；没有模拟分析或失败时伪造内容。区域编辑使用明确的 JSON 坐标输入，尚未移植源门户的图形框选操作。已有源数据不在本次迁移范围。

回归测试位于 `apps/server/test/mistakes.test.ts`，覆盖状态流转、快照保留、权限、AI 输出边界、区域冲突、版本冲突与退回重新提交。集成验证已通过 `npm run typecheck`、`npm test`（206 项服务端测试及 6 项客户端测试）和 `npm run build`。真实视觉模型分析尚未联调。
