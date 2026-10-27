# Deployment guide

The release package contains compiled JS. The server needs only Node, with no source code or `npm install` required.

## Deployment structure

```
浏览器 ──HTTPS──> Nginx（443）
                   ├─ /api/*  → 后端  127.0.0.1:8787  （server/index.js）
                   └─ 其他     → 前端  127.0.0.1:3000  （web/apps/web/server.js）
                                                        后端 ──HTTPS──> 模型网关（LLM_BASE_URL）
```

Both the frontend and backend listen only on localhost. Only Nginx ports 80 and 443 are exposed externally.

应用还提供每客户端频率限制、持久化每日模型调用上限和输出 token 上限；部署前按 [上线保护与数据管理](production-safeguards.md) 确认额度、可信代理、单实例边界及学生数据处理规则。Nginx 的 `limit_req` 继续保留。

Tutoring now requires account login: configure `AUTH_JWT_SECRET`, first-start `AUTH_ADMIN_USERNAME`/`AUTH_ADMIN_PASSWORD`, and `AUTH_COOKIE_SECURE=true` under HTTPS. The supplied systemd unit stores accounts and tutoring conversations outside releases at `/opt/ai-tutor/data/auth.sqlite`; create that directory owned by `aitutor` before starting the service. The existing `AUTH_DATABASE_PATH` is reused and the two tutoring tables initialize automatically, with no new required configuration. Preserve and back up this path on upgrades/rollback. See [account configuration](auth.md#setup-and-persistence).

学习模块另存 `/opt/ai-tutor/data/learning.sqlite`，由服务单元的 `LEARNING_DATABASE_PATH` 固定在发布目录外；数据库内包含学生、教职、图片及历史来源、错题、作业和词汇状态。升级、回滚与备份必须同时保留认证库和学习库，按 SQLite 一致性备份方式处理 WAL，不能在进程写入时仅复制主库。Lexarbor 词库与教材录音通过 `LEXARBOR_BASE_URL` 连接，未配置时这部分接口报告不可用，其他学习模块不受影响。


## 1. Server requirements

| Item | Requirement |
|---|---|
| System | Linux (Ubuntu 22.04+ / Debian 12+ / CentOS Stream 9, etc., using systemd) |
| Node | 22.19+ or 24 (check with `node -v`); Pi durable runtime and built-in SQLite are required |
| Nginx | 1.18 or later. On Ubuntu 24.04, `apt install nginx` installs 1.24 |
| Resources | 1 core and 1 GB are sufficient; most time is spent waiting for the model API |
| Network | The server can reach `LLM_BASE_URL`; a domain name and HTTPS certificate are available |

The system-provided Node is usually too old (Ubuntu 24.04's apt repository has version 18). Install through NodeSource; for example, on Ubuntu:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 2. Packaging (on the development machine)

```bash
npm run package
```

The script installs dependencies, checks types, runs tests, and builds the application in sequence, then creates `release/ai-tutor-<日期>-<提交号>.tar.gz`. The package contains:

```
ai-tutor-<版本>/
├── server/index.js        后端，依赖已全部打进这一个文件
├── web/apps/web/server.js 前端（Next standalone，自带最小依赖）
├── deploy/                systemd 服务文件和 Nginx 配置
├── .env.example           配置说明
├── DEPLOY.md              本文档
└── VERSION
```

The frontend's `/api` forwarding address is fixed at build time and defaults to `http://127.0.0.1:8787`, with the frontend and backend on the same machine. When deploying with Nginx as described here, Nginx forwards `/api` directly to the backend, so this address is unused and can remain at its default. Only when Nginx is not used and the backend runs on another machine must it be set during packaging: `API_ORIGIN=http://10.0.0.2:8787 npm run package`.

## 3. Initial deployment

Run all commands below on the server.

### 1. Create the service user and directories

```bash
sudo useradd --system --home /opt/ai-tutor --shell /usr/sbin/nologin aitutor
sudo mkdir -p /opt/ai-tutor/releases
```

Directory structure: extract each version into its own directory under `releases/`. `current` is a symbolic link to the active version. Keep `.env` outside the version directories so upgrades do not overwrite it.

```
/opt/ai-tutor/
├── .env
├── current -> releases/ai-tutor-<版本>
└── releases/
```

### 2. Upload and extract

```bash
# 在开发机上
scp release/ai-tutor-<版本>.tar.gz user@服务器:/tmp/

# 在服务器上
sudo tar -xzf /tmp/ai-tutor-<版本>.tar.gz -C /opt/ai-tutor/releases/
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<版本> /opt/ai-tutor/current
```

### 3. Configure

```bash
sudo cp /opt/ai-tutor/current/.env.example /opt/ai-tutor/.env
sudo vim /opt/ai-tutor/.env
```

Required settings:

| Setting | Description |
|---|---|
| `LLM_API_KEY` | The model service's API Key |
| `LLM_BASE_URL` | The model API address, ending at `/v1`, for example `https://aiapi.guwave.com/v1` |
| `LLM_MODEL` | Must be a multimodal model, for example `gpt-5.6-sol` or `qwen3-vl-plus` |
| `AUTH_JWT_SECRET` | Random signing secret of at least 32 characters |
| `AUTH_ADMIN_USERNAME` / `AUTH_ADMIN_PASSWORD` | First-start administrator credentials; see [password policy](auth.md#authentication-and-policies) |
| `AUTH_COOKIE_SECURE` | Set `true` behind HTTPS |
| `LEARNING_DATABASE_PATH` | 学习 SQLite；服务单元固定为 `/opt/ai-tutor/data/learning.sqlite` |
| `LEXARBOR_BASE_URL` | 外部词库、出题和教材录音服务地址；使用词汇/录音功能时配置 |

`PORT` defaults to 8787 and `HOST` to `127.0.0.1`; they generally do not need to be changed.

Restrict permissions because `.env` contains secrets:

```bash
sudo mkdir -p /opt/ai-tutor/data
sudo chown -R aitutor:aitutor /opt/ai-tutor
sudo chmod 600 /opt/ai-tutor/.env
```

### 4. Start the services

```bash
which node   # 如果不是 /usr/bin/node，先改两个 service 文件里的 ExecStart
sudo cp /opt/ai-tutor/current/deploy/ai-tutor-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ai-tutor-server ai-tutor-web
```

Check:

```bash
systemctl status ai-tutor-server ai-tutor-web
curl http://127.0.0.1:8787/health          # 应返回 {"ok":true}
curl -I http://127.0.0.1:3000              # 应返回 200
```

The backend validates configuration at startup. If configuration is invalid, the service exits immediately; `journalctl -u ai-tutor-server -n 50` shows the configuration error (“配置错误：……”) and the specific missing setting.

### 5. Configure Nginx and HTTPS

```bash
sudo cp /opt/ai-tutor/current/deploy/nginx.conf /etc/nginx/conf.d/ai-tutor.conf
sudo vim /etc/nginx/conf.d/ai-tutor.conf   # 改域名和证书路径
sudo nginx -t && sudo systemctl reload nginx
```

Keep these settings, which are directly relevant to this project:

| Setting | Reason |
|---|---|
| `proxy_buffering off` | Tutor replies are streamed; buffering delays display until generation is complete |
| `proxy_read_timeout 300s` | Solving complex diagram problems may take one or two minutes; Nginx's default 60-second timeout would disconnect them |
| `client_max_body_size 10m` | Uploaded photos are usually only a few hundred KB after compression; this leaves sufficient headroom |
| `limit_req` | Every model call incurs a cost. Limit call frequency by IP to prevent abuse. Increase `rate` as needed for shared outbound IPs, such as schools |

Use a cloud provider's free certificate, or request a Let's Encrypt certificate with certbot. Servers in mainland China need ICP filing before using a domain name.

For local network testing without a domain name, create a self-signed certificate for the IP (the browser will warn that the certificate is untrusted; choose the option to continue), and replace `tutor.example.com` in the configuration with the server IP:

```bash
sudo mkdir -p /etc/nginx/ssl
sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /etc/nginx/ssl/tutor.example.com.key -out /etc/nginx/ssl/tutor.example.com.pem \
  -subj "/CN=192.168.20.31" -addext "subjectAltName=IP:192.168.20.31"
```

### 6. Verify the deployment

Open `https://你的域名` on a phone and complete these checks:

1. Before login, verify protected tutoring requests return 401; sign in at `/account` over HTTPS, then return to the homepage.
2. Submit an example problem or photograph and check that the detailed answer appears incrementally; follow up with text or another image.
3. Open “历史”, select the completed conversation and continue asking. Choose “新题”, then confirm the earlier saved conversation remains available. Cancel or fail a turn and reload history to confirm its partial reply was not saved.

## 4. Upgrading

```bash
# 解压新版本，切换软链接，重启
sudo tar -xzf /tmp/ai-tutor-<新版本>.tar.gz -C /opt/ai-tutor/releases/
sudo chown -R aitutor:aitutor /opt/ai-tutor/releases
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<新版本> /opt/ai-tutor/current
sudo systemctl restart ai-tutor-server ai-tutor-web
```

Restarting interrupts requests in progress; completed conversations remain in `AUTH_DATABASE_PATH`. Interrupted turns stay out of public history, but durable execution checkpoints are retained; see [request-driven recovery](durable-conversations.md). Deploy the frontend and backend together for login and saved history; external clients also need cookie login, JSON and `X-Requested-With: ai-tutor` on POST requests. This change reuses existing configuration and initializes the three tutoring tables automatically (the durable journal on first chat). Leave `.env` and both persistent databases in place. If a future version adds configuration settings, the release notes will describe them; add them using `.env.example` as a reference.

## 5. Rollback

Point the symbolic link back to the previous version, then restart:

```bash
ls /opt/ai-tutor/releases/
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<上一个版本> /opt/ai-tutor/current
sudo systemctl restart ai-tutor-server ai-tutor-web
```

Keep the most recent few version directories and delete the rest. Retain the current auth and learning databases, check the older build's schema compatibility, and roll back matching frontend/backend builds. A release from before mandatory login or saved history can restore anonymous access or omit the history UI; the stored data remaining on disk does not mean that older release exposes it.

## 6. Routine operations

| Operation | Command |
|---|---|
| View backend logs | `journalctl -u ai-tutor-server -f` |
| View frontend logs | `journalctl -u ai-tutor-web -f` |
| Restart | `sudo systemctl restart ai-tutor-server ai-tutor-web` |
| Apply configuration changes | Edit `/opt/ai-tutor/.env`, then run `sudo systemctl restart ai-tutor-server` |
| Current version | `cat /opt/ai-tutor/current/VERSION` |

The backend logs one line per request, including the endpoint and elapsed time, for example `--> POST /api/v1/problems/solve 200 88s`. Failed model calls log `llm call failed` and the reason; API Keys do not appear in logs.

## 7. Troubleshooting

| Symptom | Cause and resolution |
|---|---|
| The page reports that the AI service is temporarily unavailable (“AI 服务暂时不可用”) | The backend cannot reach the model gateway, or the Key or model name is incorrect. Check the reason following `llm call failed` in backend logs |
| Backend logs ask whether LLM_BASE_URL ends in /v1 (“请检查 LLM_BASE_URL 是否以 /v1 结尾”) | The address is missing `/v1`, so requests reach the gateway's web page |
| A diagram problem fails after a long wait | Nginx's `proxy_read_timeout` is too short; confirm it is 300s |
| The tutor's reply appears all at once instead of incrementally | Confirm Nginx has `proxy_buffering off`. If buffering is already off, the model gateway itself is not streaming |
| Photo upload returns 413 | Nginx's `client_max_body_size` is too small |
| The page returns 429 | Rate limiting was triggered; increase `limit_req_zone`'s `rate` |
| The service fails to start and logs a configuration error (“配置错误”) | `.env` is missing required settings; add them as indicated |
