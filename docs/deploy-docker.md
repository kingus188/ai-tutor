# Docker 单镜像部署

一个镜像装下整个应用：前端 Next（对外，默认 3000 端口）和后端（只监听容器内
`127.0.0.1:8787`）由 `deploy/docker/entrypoint.mjs` 作为 PID 1 拉起，子进程崩溃 3 秒后
自动重启。浏览器只需要访问前端一个端口，`/api` 由前端在编译期写死的地址转发给同容器的
后端。配置通过环境变量注入（`--env-file`），`.env` 不会打进镜像。

基础镜像默认 `node:22-bookworm-slim`，Docker Hub 拉不动时可以换已缓存的源：

```bash
docker build --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:24-alpine -t ai-tutor:版本 .
```

产物是纯 JS（sharp 已在构建时剔除），`--platform linux/amd64` 可以直接交叉构建给 x86
服务器，无原生依赖问题。本地构建需要 buildx（Docker Desktop 自带；Colima 需要
`brew install docker-buildx`）。

## 启动

```bash
cp .env.example .env                # 填 LLM_API_KEY、LLM_BASE_URL、LLM_MODEL、SOLUTION_SECRET
docker run -d --name ai-tutor --restart unless-stopped \
  -p 3000:3000 --env-file .env \
  ai-tutor:版本
```

或者直接用启动脚本（效果相同，会等健康检查通过才返回）：

```bash
deploy/docker/run.sh ai-tutor:版本
PORT=8080 deploy/docker/run.sh ghcr.io/kingus188/ai-tutor:0.1.0
```

发布 Release 时 CI 会自动构建 `ghcr.io/kingus188/ai-tutor` 的多架构镜像
（amd64 / arm64），服务器上可以跳过本地构建直接拉取。

`.env` 缺必填项时后端会反复退出重启，容器变为 unhealthy，`docker logs ai-tutor` 里能看到
「配置错误」的具体原因。

检查：

```bash
docker ps                                    # STATUS 应为 healthy
curl -I http://127.0.0.1:3000                # 200
```

## 容器外仍需要网关

镜像不含 TLS 和限流，公网部署时在容器前保留一层网关（宿主机 Nginx / 云 LB / Cloudflare
等），沿用 [deploy.md](deploy.md) 里 Nginx 配置的这几项：

| 配置 | 原因 |
|---|---|
| `proxy_buffering off` | 老师的回复是流式输出 |
| `proxy_read_timeout 300s` | 复杂图形题解题耗时 |
| `client_max_body_size 10m` | 拍照上传 |
| `limit_req` | 防止模型接口被刷（费用保护） |

内网测试可以不加密钥直接裸跑 3000 端口（拍照在 HTTP 下也能调起相机）。

## 升级与回滚

```bash
docker build -t ai-tutor:新版本 .
docker stop ai-tutor && docker rm ai-tutor
docker run -d --name ai-tutor --restart unless-stopped -p 3000:3000 --env-file .env ai-tutor:新版本
# 回滚：用旧版本 tag 重复上面的 run
```

重启时进行中的对话会失效（与 systemd 部署一致），`SOLUTION_SECRET` 保持不变即可。
