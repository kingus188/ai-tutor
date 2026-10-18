# Single-image Docker deployment

One image contains the entire application: the Next frontend (externally accessible, on port 3000 by default) and the backend (listening only on
`127.0.0.1:8787` inside the container) are started by `deploy/docker/entrypoint.mjs` as PID 1. Crashed child processes restart automatically after 3 seconds.
The browser needs only the frontend port; the frontend forwards `/api` to the backend in the same container using an address fixed at build time.
Configuration is injected through environment variables (`--env-file`), and `.env` is excluded from the image.

The default base image is `node:22-bookworm-slim`. If Docker Hub is inaccessible, switch to a cached source:

```bash
docker build --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:24-alpine -t ai-tutor:版本 .
```

The build output is pure JS (sharp is excluded during the build), so `--platform linux/amd64` can cross-build directly for x86
servers without native dependency problems. Local builds require buildx (included with Docker Desktop; for Colima, run
`brew install docker-buildx`).

## Starting the container

```bash
cp .env.example .env                # 填 LLM_API_KEY、LLM_BASE_URL、LLM_MODEL、SOLUTION_SECRET
docker run -d --name ai-tutor --restart unless-stopped \
  -p 3000:3000 --env-file .env \
  ai-tutor:版本
```

Alternatively, use the startup script (the same behavior, with a wait until the health check passes):

```bash
deploy/docker/run.sh ai-tutor:版本
PORT=8080 deploy/docker/run.sh ghcr.io/kingus188/ai-tutor:0.1.0
```

Publishing a Release automatically triggers CI to build a multi-architecture image for `ghcr.io/kingus188/ai-tutor`
(amd64 / arm64). The server can pull it directly without building locally.

If `.env` is missing required settings, the backend repeatedly exits and restarts, and the container becomes unhealthy. `docker logs ai-tutor` shows
the specific reason alongside the configuration error message (「配置错误」).

Check:

```bash
docker ps                                    # STATUS 应为 healthy
curl -I http://127.0.0.1:3000                # 200
```

## An external gateway is still required

The image does not include TLS or rate limiting. For public deployments, keep a gateway in front of the container (host Nginx / cloud LB / Cloudflare,
etc.) and retain these Nginx settings from [deploy.md](deploy.md):

| Setting | Reason |
|---|---|
| `proxy_buffering off` | Tutor replies are streamed |
| `proxy_read_timeout 300s` | Complex diagram problems take time to solve |
| `client_max_body_size 10m` | Photo uploads |
| `limit_req` | Prevent abuse of the model API (cost protection) |

For local network testing, port 3000 can be exposed directly without adding an access key (the camera can also launch over HTTP).

## Upgrades and rollback

```bash
docker build -t ai-tutor:新版本 .
docker stop ai-tutor && docker rm ai-tutor
docker run -d --name ai-tutor --restart unless-stopped -p 3000:3000 --env-file .env ai-tutor:新版本
# 回滚：用旧版本 tag 重复上面的 run
```

Conversations in progress become invalid on restart (the same as with systemd deployment); keep `SOLUTION_SECRET` unchanged.
