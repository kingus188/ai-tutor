# Single-image Docker deployment

One image contains the entire application: the Next frontend (externally accessible, on port 3000 by default) and the backend (listening only on
`127.0.0.1:8787` inside the container) are started by `deploy/docker/entrypoint.mjs` as PID 1. Crashed child processes restart automatically after 3 seconds.
The browser needs only the frontend port; the frontend forwards `/api` to the backend in the same container using an address fixed at build time.
Configuration is injected through environment variables (`--env-file`), and `.env` is excluded from the image.

The account module requires Node 22.13+ (or 24), a random `AUTH_JWT_SECRET` and first-start administrator credentials in `.env`; set `AUTH_COOKIE_SECURE=true` when serving through HTTPS. Persist `/app/data` using a named volume or bind mount. `deploy/docker/run.sh` does this automatically using `AUTH_VOLUME` (default `${NAME}-data`). For every manual `docker run` example below, also add `-v ai-tutor-data:/app/data`. Keep this volume across rebuilds, upgrades and rollback. See [accounts and permissions](auth.md).


The default base image is `node:22-bookworm-slim`. If Docker Hub is inaccessible, switch to a cached source:

```bash
docker build --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:24-alpine -t ai-tutor:版本 .
```

The build output is pure JS (sharp is excluded during the build), so `--platform linux/amd64` can cross-build directly for x86
servers without native dependency problems. Local builds require buildx (included with Docker Desktop; for Colima, run
`brew install docker-buildx`).

## Starting the container

```bash
cp .env.example .env                # 填模型配置、AUTH_JWT_SECRET 和首次启动管理员凭据
docker run -d --name ai-tutor --restart unless-stopped \
  -p 3010:3000 --env-file .env -v ai-tutor-data:/app/data \
  ai-tutor:版本
```

Alternatively, use the startup script (the same behavior, with a wait until the health check passes):

```bash
PORT=3010 deploy/docker/run.sh ai-tutor:版本
PORT=8080 deploy/docker/run.sh ghcr.io/kingus188/ai-tutor:0.1.2
```

Publishing a Release automatically triggers CI to build a multi-architecture image for `ghcr.io/kingus188/ai-tutor`
(amd64 / arm64). The server can pull it directly without building locally.

If `.env` is missing required settings, the backend repeatedly exits and restarts, and the container becomes unhealthy. `docker logs ai-tutor` shows
the specific reason alongside the configuration error message (「配置错误」).

Check:

```bash
docker ps                                    # STATUS 应为 healthy
curl -I http://127.0.0.1:3010                # 200
```

## External tutoring over the LAN

Publish only the web port: host `3010:3000` forwards both the page and `/api/v1/*`. The backend remains bound to container loopback `127.0.0.1:8787`; do not publish 8787. An external Portal backend can use `http://<server-ip>:3010` as its base URL. See the [API guide](api.md) and [runnable Node client](../examples/tutoring-client.mjs) for direct chat, optional recognition/structured solving, history, limits, errors and cancellation.

For a URL prefix, build a separate image:

```bash
docker build --build-arg BASE_PATH=/tutor -t ai-tutor:prefixed .
docker run -d --name ai-tutor-prefixed --restart unless-stopped \
  -p 3010:3000 --env-file .env -v ai-tutor-data:/app/data ai-tutor:prefixed
# Base URL: http://<server-ip>:3010/tutor
# Chat URL: http://<server-ip>:3010/tutor/api/v1/tutoring/chat
node examples/tutoring-client.mjs http://192.168.20.31:3010/tutor --text '解方程 x + 1 = 3。'
```

Use one container per host port. `BASE_PATH` is a Docker **build argument** that sets `NEXT_PUBLIC_BASE_PATH` for Next and the browser API prefix. Use a leading slash and no trailing slash, such as `/tutor`; omit it for a root deployment. Changing a runtime environment variable alone does not change the built paths. Next removes the prefix when rewriting to the private backend's `/api/v1/*`. Its backend `API_ORIGIN` is also fixed at build time, defaulting to `http://127.0.0.1:8787`; keep that default for this single-container layout. The Dockerfile does not offer an `API_ORIGIN` build argument. For a custom non-Docker build, set `API_ORIGIN` before `npm run build`.

Model keys and provider settings belong only in the server environment. Chat accepts the question and full conversation history directly; no solution secret or encrypted state is required. The integrating application and gateway own access control for public tutoring, stored conversation history and forwarding caller cancellation. The account module authenticates account administration only; it does not add service authentication or restrict tutoring endpoints.

## An external gateway is still required

The image includes application rate limiting and a persistent daily model-call quota, but does not terminate TLS. Configure limits and trusted client addresses using [production safeguards](production-safeguards.md). For public deployments, keep a gateway in front of the container (host Nginx / cloud LB / Cloudflare,
etc.) and retain these Nginx settings from [deploy.md](deploy.md):

| Setting | Reason |
|---|---|
| `proxy_buffering off` | Tutor replies are streamed |
| `proxy_read_timeout 300s` | Complex diagram problems take time to solve |
| `proxy_send_timeout 300s` | Allow long upstream requests |
| `client_max_body_size 10m` | Photo uploads |
| `limit_req` | Prevent abuse of the model API (cost protection) |

Next's own proxy timeout is **180 seconds**; a 300-second Nginx timeout does not extend it. Disable response buffering at every gateway hop and forward disconnects, so cancelling a client stops its model operation. When putting Nginx in front of this single-image layout, forward the public path (including `/tutor` when built) to the web port; apply these streaming settings to the location carrying API traffic. The separate systemd example's direct backend upstream applies to that deployment layout. Nginx's 10 MiB body limit does not raise the application's 8 MiB limit, and gateway errors may have a different response format.

## Upgrades and rollback

```bash
docker build -t ai-tutor:新版本 .
docker stop ai-tutor && docker rm ai-tutor
docker run -d --name ai-tutor --restart unless-stopped -p 3010:3000 --env-file .env -v ai-tutor-data:/app/data ai-tutor:新版本
# 回滚：用旧版本 tag 重复上面的 run
```

Restarting interrupts active HTTP requests. Clients retain the question, images and history and choose whether to resend interrupted turns; there is no server-side conversation store or encryption key. Upgrade the frontend and backend together when moving from v0.1.1's encrypted-state API to direct answers. Rollback uses a matching older frontend/backend image and its previous configuration; no data migration is needed. Keep the image's build-time base path consistent with the client URL.
