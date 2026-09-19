# AI 学习辅导（初中全学科）

学生拍照上传题目 → AI 识别并解题（标准解答加密保存，学生看不到）→ 按学科策略一步步引导学生自己做出来。

## 启动

```bash
npm install
cp .env.example .env   # 填 LLM_API_KEY 和 SOLUTION_SECRET
npm run dev        # 前端 http://localhost:3000，后端 http://localhost:8787
```

其他命令都在根目录执行：`npm test`、`npm run typecheck`、`npm run build`。

生产环境：后端运行 `npm run build && npm start -w @ai-tutor/server`，前端用 `API_ORIGIN` 环境变量指定后端地址。

手机测试：同一局域网下访问 `http://<电脑IP>:3000`。拍照用的是系统拍照控件（`<input type="file" capture>`），普通 HTTP 下也能直接调起相机，不需要 HTTPS。手机打不开时，检查 Mac 防火墙是否允许 node 接受传入连接。

## 调教引导效果

- `apps/server/src/modules/tutoring/tutor.prompt.ts`：引导规则
- `apps/server/src/modules/tutoring/subject-strategies.ts`：各学科策略
- `apps/server/src/modules/problem/solve.prompt.ts`：识别和解题

目录结构、模块边界和以后怎么扩展，见 [docs/architecture.md](docs/architecture.md)。
