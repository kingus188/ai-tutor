# 部署文档

发布包里是编译好的 JS，服务器上只需要装 Node，不需要源码，也不需要执行 `npm install`。

## 部署结构

```
浏览器 ──HTTPS──> Nginx（443）
                   ├─ /api/*  → 后端  127.0.0.1:8787  （server/index.js）
                   └─ 其他     → 前端  127.0.0.1:3000  （web/apps/web/server.js）
                                                        后端 ──HTTPS──> 模型网关（LLM_BASE_URL）
```

前端和后端都只监听本机，对外只开放 Nginx 的 80 和 443 端口。

## 一、服务器要求

| 项目 | 要求 |
|---|---|
| 系统 | Linux（Ubuntu 22.04+ / Debian 12+ / CentOS Stream 9 等，使用 systemd） |
| Node | 22 或 24（`node -v` 确认） |
| Nginx | 1.18 以上。Ubuntu 24.04 直接 `apt install nginx`（1.24）即可 |
| 配置 | 1 核 1G 就够，耗时主要在模型接口 |
| 网络 | 服务器能访问 `LLM_BASE_URL`；有域名和 HTTPS 证书 |

系统自带的 Node 通常太旧（Ubuntu 24.04 的 apt 源里是 18），用 NodeSource 安装，以 Ubuntu 为例：

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 二、打包（在开发机上）

```bash
npm run package
```

脚本依次执行安装依赖、类型检查、测试、编译，最后生成 `release/ai-tutor-<日期>-<提交号>.tar.gz`。包里的内容：

```
ai-tutor-<版本>/
├── server/index.js        后端，依赖已全部打进这一个文件
├── web/apps/web/server.js 前端（Next standalone，自带最小依赖）
├── deploy/                systemd 服务文件和 Nginx 配置
├── .env.example           配置说明
├── DEPLOY.md              本文档
└── VERSION
```

前端转发 `/api` 的地址是在编译时写死的，默认是 `http://127.0.0.1:8787`，也就是前后端在同一台机器。按本文档用 Nginx 部署时，`/api` 由 Nginx 直接转给后端，这个地址用不上，保持默认就行。只有不用 Nginx、后端又在别的机器上时，才需要在打包时指定：`API_ORIGIN=http://10.0.0.2:8787 npm run package`。

## 三、首次部署

以下命令都在服务器上执行。

### 1. 创建运行用户和目录

```bash
sudo useradd --system --home /opt/ai-tutor --shell /usr/sbin/nologin aitutor
sudo mkdir -p /opt/ai-tutor/releases
```

目录结构：每个版本解压到 `releases/` 下的独立目录，`current` 是指向当前版本的软链接，`.env` 放在版本目录之外，升级时不会被覆盖。

```
/opt/ai-tutor/
├── .env
├── current -> releases/ai-tutor-<版本>
└── releases/
```

### 2. 上传并解压

```bash
# 在开发机上
scp release/ai-tutor-<版本>.tar.gz user@服务器:/tmp/

# 在服务器上
sudo tar -xzf /tmp/ai-tutor-<版本>.tar.gz -C /opt/ai-tutor/releases/
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<版本> /opt/ai-tutor/current
```

### 3. 配置

```bash
sudo cp /opt/ai-tutor/current/.env.example /opt/ai-tutor/.env
sudo vim /opt/ai-tutor/.env
```

必须填写的项：

| 配置项 | 说明 |
|---|---|
| `LLM_API_KEY` | 模型服务的 API Key |
| `LLM_BASE_URL` | 模型接口地址，写到 `/v1` 为止，例如 `https://aiapi.guwave.com/v1` |
| `LLM_MODEL` | 必须是多模态模型，例如 `gpt-5.6-sol`、`qwen3-vl-plus` |
| `SOLUTION_SECRET` | 用 `openssl rand -hex 32` 生成。换了之后，正在进行的对话会失效 |

`PORT` 默认 8787，`HOST` 默认 `127.0.0.1`，一般不用改。

`.env` 里有密钥，要收紧权限：

```bash
sudo chown -R aitutor:aitutor /opt/ai-tutor
sudo chmod 600 /opt/ai-tutor/.env
```

### 4. 启动服务

```bash
which node   # 如果不是 /usr/bin/node，先改两个 service 文件里的 ExecStart
sudo cp /opt/ai-tutor/current/deploy/ai-tutor-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ai-tutor-server ai-tutor-web
```

检查：

```bash
systemctl status ai-tutor-server ai-tutor-web
curl http://127.0.0.1:8787/health          # 应返回 {"ok":true}
curl -I http://127.0.0.1:3000              # 应返回 200
```

后端启动时会校验配置。配置有问题时，服务会直接退出，`journalctl -u ai-tutor-server -n 50` 里能看到“配置错误：……”以及具体缺哪一项。

### 5. 配置 Nginx 和 HTTPS

```bash
sudo cp /opt/ai-tutor/current/deploy/nginx.conf /etc/nginx/conf.d/ai-tutor.conf
sudo vim /etc/nginx/conf.d/ai-tutor.conf   # 改域名和证书路径
sudo nginx -t && sudo systemctl reload nginx
```

配置里有几项和本项目直接相关，不要删：

| 配置 | 原因 |
|---|---|
| `proxy_buffering off` | 老师的回复是流式输出，开着缓冲会等全部生成完才显示 |
| `proxy_read_timeout 300s` | 复杂图形题解题可能要一两分钟，Nginx 默认 60 秒就会断开 |
| `client_max_body_size 10m` | 上传的照片压缩后通常只有几百 KB，这里留足余量 |
| `limit_req` | 每次调用模型都会产生费用，按 IP 限制调用频率，防止被刷。学校等共用出口 IP 的场景按需调大 `rate` |

证书可以用云厂商的免费证书，或者用 certbot 申请 Let's Encrypt 证书。国内服务器使用域名需要先完成 ICP 备案。

内网测试环境没有域名时，可以给 IP 签一张自签名证书（浏览器会提示证书不受信任，点“继续访问”即可），并把配置里的 `tutor.example.com` 换成服务器 IP：

```bash
sudo mkdir -p /etc/nginx/ssl
sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /etc/nginx/ssl/tutor.example.com.key -out /etc/nginx/ssl/tutor.example.com.pem \
  -subj "/CN=192.168.20.31" -addext "subjectAltName=IP:192.168.20.31"
```

### 6. 验收

用手机打开 `https://你的域名`，完成以下操作：

1. 点“试试这样问”里的一道题，能看到题目卡片，老师开始引导。
2. 拍一道题，识别正常。图形题要等几十秒，页面会显示等待提示。
3. 回复老师，老师的回复逐段出现。

## 四、升级

```bash
# 解压新版本，切换软链接，重启
sudo tar -xzf /tmp/ai-tutor-<新版本>.tar.gz -C /opt/ai-tutor/releases/
sudo chown -R aitutor:aitutor /opt/ai-tutor/releases
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<新版本> /opt/ai-tutor/current
sudo systemctl restart ai-tutor-server ai-tutor-web
```

重启时正在进行的请求会中断，学生重新发送一次就行。`.env` 不用动。新版本如果新增了配置项，发布说明里会注明，对照 `.env.example` 补上。

## 五、回滚

把软链接指回上一个版本，再重启：

```bash
ls /opt/ai-tutor/releases/
sudo ln -sfn /opt/ai-tutor/releases/ai-tutor-<上一个版本> /opt/ai-tutor/current
sudo systemctl restart ai-tutor-server ai-tutor-web
```

旧版本目录可以保留最近几个，其余的直接删除。

## 六、日常运维

| 操作 | 命令 |
|---|---|
| 看后端日志 | `journalctl -u ai-tutor-server -f` |
| 看前端日志 | `journalctl -u ai-tutor-web -f` |
| 重启 | `sudo systemctl restart ai-tutor-server ai-tutor-web` |
| 修改配置后生效 | 改 `/opt/ai-tutor/.env`，然后 `sudo systemctl restart ai-tutor-server` |
| 当前版本 | `cat /opt/ai-tutor/current/VERSION` |

后端日志里每个请求都有一行，包含接口和耗时，例如 `--> POST /api/v1/problems/solve 200 88s`。模型调用失败时会记录 `llm call failed` 和原因，日志里不会出现 API Key。

## 七、常见问题

| 现象 | 原因和处理 |
|---|---|
| 页面提示“AI 服务暂时不可用” | 后端连不上模型网关，或 Key、模型名写错。看后端日志里 `llm call failed` 后面的原因 |
| 后端日志提示“请检查 LLM_BASE_URL 是否以 /v1 结尾” | 地址少写了 `/v1`，请求打到了网关的网页上 |
| 图形题等很久之后报错 | Nginx 的 `proxy_read_timeout` 太短，确认是 300s |
| 老师的回复不是逐段出现，而是整段一起出现 | 确认 Nginx 配置了 `proxy_buffering off`。如果已经关了还是这样，是模型网关本身没有流式输出 |
| 上传照片报 413 | Nginx 的 `client_max_body_size` 太小 |
| 页面报 429 | 触发了频率限制，调大 `limit_req_zone` 的 `rate` |
| 服务起不来，日志提示“配置错误” | `.env` 缺少必填项，按提示补上 |
| 升级后所有进行中的对话都提示“题目已失效” | `SOLUTION_SECRET` 被改了。保持不变即可 |
