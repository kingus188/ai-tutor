# Single-image Docker deployment

One image contains the entire application: the Next frontend (externally accessible, on port 3000 by default) and the backend (listening only on
`127.0.0.1:8787` inside the container) are started by `deploy/docker/entrypoint.mjs` as PID 1. Crashed child processes restart automatically after 3 seconds.
The browser needs only the frontend port; the frontend forwards `/api` to the backend in the same container using an address fixed at build time.
Configuration is injected through environment variables (`--env-file`), and `.env` is excluded from the image.

The account and durable tutoring modules require Node 22.19+ (or 24), a random `AUTH_JWT_SECRET` and first-start administrator credentials in `.env`; set `AUTH_COOKIE_SECURE=true` when serving through HTTPS. Persist `/app/data` using a named volume or bind mount. `deploy/docker/run.sh` does this automatically using `AUTH_VOLUME` (default `${NAME}-data`). For every manual `docker run` example below, also add `-v ai-tutor-data:/app/data`. Keep this volume across rebuilds, upgrades and rollback. See [accounts and permissions](auth.md).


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

Publish only the web port: host `3010:3000` forwards both the page and `/api/v1/*`. The native backend remains bound to container loopback `127.0.0.1:8787`; do not publish 8787. An external client using AI Tutor account sessions can use `http://<server-ip>:3010` as its base URL. The unchanged Ruoyu BFF instead needs the separate [private compatibility listener](#private-ruoyu-bff-compatibility-listener). See the [API guide](api.md) and [runnable Node client](../examples/tutoring-client.mjs) for session-based chat, optional recognition/structured solving, history, limits, errors and cancellation.

An external session client must first log in with an existing account and retain its session cookie; export `AUTH_USERNAME` and `AUTH_PASSWORD` before running the Node example. Use HTTPS when `AUTH_COOKIE_SECURE=true`; HTTP examples apply to local testing with Secure cookies disabled. Recreate containers after changing environment-file values; a container restart alone does not reload them.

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

Model keys and provider settings belong only in the server environment. Native public chat, recognition and structured solving require an account session cookie, JSON and `X-Requested-With: ai-tutor`. First-turn chat omits `conversationId`; follow-ups send that id and only the new user message, while the server loads saved history and images for the signed-in user. Completed turns are stored in the existing `/app/data/auth.sqlite` (`AUTH_DATABASE_PATH`); the two tutoring tables initialize automatically and add no required environment setting. Session-client integrations and their gateway must forward cookies, `X-Conversation-Id` and caller cancellation; browser clients use the same-origin proxy.

## Private Ruoyu BFF compatibility listener

Use an AI Tutor build implementing `RUOYU_COMPAT_PORT`, an integer from `0` to `65535`. Its default `0` disables compatibility access; a positive value starts a separate listener with hostname fixed to `127.0.0.1` and must differ from native `PORT`. In this image the native port is fixed to `8787`, so `RUOYU_COMPAT_PORT=8788` is an example. This listener requires no Bearer token or Cookie. It rejects requests containing `Origin` or any `Sec-Fetch-Site` header, including same-origin values; POSTs still require JSON. Keep the native listener and Next cookie/CSRF protection intact, keep Next's `API_ORIGIN` pointed at the native backend, and never route public traffic to the compatibility port.

Only `GET /health`, `GET /api/v1/models` and `POST /api/v1/problems/recognize`, `/api/v1/problems/solve`, `/api/v1/tutoring/chat` are available there. Chat is stateless: resend full history including original user images, omit `conversationId`, and expect plain text by default or NDJSON with `reasoning: true`. No tutoring history or durable checkpoints are stored in the database. The same validation, 8 MiB body limit, rate/output limits and model quota apply; usage metadata can still be persisted. See the [API contract](api.md#ruoyu-bff-private-compatibility-listener).

The unchanged Ruoyu BFF uses its existing `AiTutorService:Url` (`AiTutorService__Url` in the environment), or the existing startup script's `AI_TUTOR_URL` mapping, pointed at the **private base URL** without `/api/v1` or Next's `/tutor` prefix. No new BFF code or configuration keys are required. Enabling the AI Tutor port, changing the existing upstream URL and arranging private network access are still deployment work.

Docker's `127.0.0.1` belongs to the container's network namespace. Neither a host BFF, a host Nginx instance nor another bridge-network container can automatically reach it, even on the same physical machine. Do not directly publish the compatibility port with `-p`; port publishing targets the container network interface, not its loopback listener. Choose an explicit topology:

- With a host deployment, AI Tutor and the BFF can use same-host `http://127.0.0.1:8788`; for a remote BFF, a host gateway can reach that loopback listener and expose a separately allowlisted private endpoint.
- With Docker, the BFF or private gateway must share AI Tutor's network namespace to reach `127.0.0.1:8788`. Sharing only a bridge network is insufficient. A gateway in that namespace needs a separately configured private ingress restricted to the BFF source; the default image/run script does not provision it.

For a **host deployment** with host Nginx, this root-path example uses illustrative private addresses: `10.20.0.10` is the gateway and `10.20.0.25` is the BFF's actual source address as seen by Nginx. Replace them for the deployment and enforce the same restriction at the firewall. Do not place this server block on a public listener or forward a public virtual host to it. The unchanged BFF would use `AiTutorService:Url=http://10.20.0.10:8789`.

```nginx
server {
    listen 10.20.0.10:8789;
    server_name _;
    allow 10.20.0.25;
    deny all;
    client_max_body_size 8m;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_cache off;
        gzip off;
        proxy_connect_timeout 175s;
        proxy_read_timeout 175s;
        proxy_send_timeout 175s;
        send_timeout 175s;
        proxy_ignore_client_abort off;
    }
}
```

Preserve `Origin` and `Sec-Fetch-Site` headers so browser-origin requests remain rejectable; do not strip them to bypass the check. Restrict by the actual network source, not caller-supplied forwarding headers. Use private TLS when the cross-host transport requires it. The 175-second gateway timeouts do not extend the BFF's existing timeout budgets. Keep buffering/cache disabled and propagate disconnects at every hop. This host example cannot reach a normal bridge container's loopback; a container gateway requires the shared-namespace topology above.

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

## cpolar HTTPS deployment

For the live deployment on `192.168.31.5`, see the [cpolar deployment and operations guide](deploy-cpolar.md) (Chinese). It records the deployed image, online model settings, gateway and tunnel boundaries, current URL, operational commands, fixed-domain setup, backup/rollback precautions, and observed verification. Keep host-specific facts there rather than duplicating them in this general image guide.

## Upgrades and rollback

```bash
docker build -t ai-tutor:新版本 .
docker stop ai-tutor && docker rm ai-tutor
docker run -d --name ai-tutor --restart unless-stopped -p 3010:3000 --env-file .env -v ai-tutor-data:/app/data ai-tutor:新版本
# 回滚：用旧版本 tag 重复上面的 run
```

Restarting interrupts active HTTP requests. Completed turns remain in the persisted auth database; interrupted or cancelled turns stay out of public history, while durable checkpoints are retained. Clients choose whether to retry with the same conversation id; see [recovery semantics and backup boundaries](durable-conversations.md). Deploy the frontend and backend together for login and conversation history, and update external clients to log in and send cookies/custom headers. Existing configuration and the persistent `/app/data` volume are reused; the new tutoring tables initialize automatically. Rollback uses a matching older frontend/backend image and its previous configuration; verify database compatibility and keep current data rather than restoring an old snapshot. Older releases may allow anonymous requests or lack history access. Keep the image's build-time base path consistent with the client URL.
