# AI Tutor：cpolar 公网部署与运维

本文记录 `192.168.31.5` 上的实际部署，核对日期为 **2026-10-26**。适用于维护这台主机，不替代[通用 Docker 部署指南](deploy-docker.md)或[单独 systemd 部署指南](deploy.md)。

## 当前部署

| 项目 | 当前值 |
|---|---|
| SSH | `zhf@192.168.31.5`，密钥认证 |
| 主机 | `zhf-Mi-Laptop-Pro-15`，Ubuntu 24.04.5 LTS，x86_64 |
| 公网入口 | <https://aitutor.vip.cpolar.cn>，已预留的固定子域名 |
| 内网入口 | <http://192.168.31.5:3010>，可查看页面，不用于账号登录 |
| cpolar 管理入口 | <http://192.168.31.5:9200/>，未穿透到公网 |
| 应用镜像 | `ai-tutor:805de71-login-20261026-110304`，基于提交 `805de7111a6b698aba0cd4392657db331dbf75ee` 加已验收的未提交登录与对话存储改动；完整源码及 SHA-256 见文末发布记录，上一稳定镜像 `ai-tutor:2ae1f83-math2` 保留 |
| 应用容器 | `ai-tutor`，已配置健康检查 |
| 网关容器 | `ai-tutor-gateway`，镜像 `nginx:alpine`，未单独配置健康检查 |
| 穿透客户端 | cpolar `3.3.12`，systemd 服务 `cpolar` |
| 隧道 | `ai-tutor`，HTTP 类型，仅生成 HTTPS 入口，区域 `cn_vip` |
| 域名状态 | 已在 China VIP 区域预留 `aitutor`，无需自有域名或 DNS 配置 |

首次接入 cpolar 时复用了主机上已有的生产镜像；随后发布的图片粘贴版本已重新构建并完成备份和验收，详见文末发布记录。两个容器使用 `restart: unless-stopped`，cpolar 已设为开机自启；手动停止的容器不会因 `unless-stopped` 自动恢复，需要手动启动。

```mermaid
flowchart LR
    User[外网浏览器] -->|HTTPS| Cloud[cpolar 云端入口]
    Cloud --> Agent[主机 cpolar 客户端]
    Agent -->|127.0.0.1:3010| Gateway[Nginx 网关容器]
    Gateway -->|ai-tutor:3000| Web[Next 生产前端]
    Web -->|容器内 127.0.0.1:8787| API[Hono 后端]
    API --> Model[模型网关]
    API --> Data[持久化认证库与学习库]
```

只有网关发布主机的 `3010` 端口，应用容器没有 host port 映射。不要为本应用额外发布后端的 `8787` 端口，也不要将数据库或 cpolar 管理页面直接穿透到公网。

## 线上配置与文件

**线上配置以服务器的 Compose 和环境文件为准，不以开发机仓库根目录的 `.env` 为准。**

| 运行项 | 当前值 |
|---|---|
| `LLM_MODEL` | `gpt-6.1-sol` |
| `LLM_BASE_URL` | `http://192.168.2.77:3000/v1` |
| `AUTH_COOKIE_SECURE` | `true`，由 Compose 覆盖环境文件 |
| `LLM_REQUESTS_PER_MINUTE` | `30` |
| `LLM_DAILY_CALL_LIMIT` | `1000`，按 UTC 日期计数并持久化 |
| `LLM_MAX_OUTPUT_TOKENS` | `4096` |
| `LLM_TRUST_PROXY` | `false` |
| `AUTH_DATABASE_PATH` | `/app/data/auth.sqlite` |
| `LEARNING_DATABASE_PATH` | `/app/data/learning.sqlite` |
| `LEXARBOR_BASE_URL` | `http://lexarbor:5008`，依赖已有 Docker 网络连通性 |

| 主机路径 | 用途 |
|---|---|
| `/data1/ai-tutor/compose.yaml` | 当前应用与网关的 Compose 定义 |
| `/data1/ai-tutor/config/runtime.env` | 模型密钥、认证秘密及运行配置，权限 `0600` |
| `/data1/ai-tutor/config/nginx-cpolar.conf` | 网关配置，挂载到 `/etc/nginx/conf.d/default.conf` |
| `/data1/ai-tutor/data/` | 挂载为容器 `/app/data`，保存两个 SQLite 库及 WAL 文件 |
| `/usr/local/bin/cpolar` | 穿透程序 |
| `/usr/local/etc/cpolar/cpolar.yml` | 隧道和账号认证配置，当前为 `nobody:nogroup`、`0600`，须保留所有者和权限；包含秘密，不能提交到仓库 |
| `/etc/systemd/system/cpolar.service` | cpolar 服务定义，以 `nobody` 用户运行 |
| `/var/log/cpolar/access.log` | cpolar 运行日志，可能包含认证信息，不要原样公开 |
| `/data1/ai-tutor/compose.before-cpolar-20261026.yaml` | 接入穿透前的 Compose 配置备份，不是数据库备份 |
| `/usr/local/etc/cpolar/cpolar.before-ai-tutor-20261026.yml` | 接入本隧道前的 cpolar 配置备份，同样包含认证秘密 |

网关对 `/api/` 保留 `30r/m`、`burst=20` 的频率限制，超限返回 429；上传上限为 10 MiB；关闭请求/响应缓冲及 API gzip，读写超时均为 300 秒。Next 代理自身仍有 180 秒超时，应用请求体上限仍为 8 MiB，外层配置不会提高这些应用限制。

cpolar 转发到本机后，访问者共用网关看到的来源地址额度；当前没有按公网真实 IP 区分限流。不要仅打开 `LLM_TRUST_PROXY` 或直接信任来访者提交的转发头。保护规则详见[上线保护与数据管理](production-safeguards.md)。当前线上已要求识题、解题和对话均登录，并将完成对话保存到现有 `AUTH_DATABASE_PATH`。2026-10-26 19:09 已联合升级前后端，公网登录、真实问答入库和刷新恢复历史的验收结果见文末；此前匿名解题记录仅反映当时版本。

`AUTH_COOKIE_SECURE=true` 要求浏览器通过 HTTPS 收发登录 Cookie。内网 HTTP 可以打开首页，但不能用它验证账号登录；这不是密码错误。

## 日常检查

先连接服务器，后续未特别标注的命令均在服务器上执行：

```bash
ssh zhf@192.168.31.5
cd /data1/ai-tutor
```

检查配置、容器状态和服务开机设置。这些命令不应打印环境文件中的密钥：

```bash
docker compose config --quiet
docker compose ps
docker compose exec -T gateway nginx -t
systemctl is-active cpolar
systemctl is-enabled cpolar
```

应用应为 `healthy`，网关应为运行中，cpolar 应分别返回 `active` 和 `enabled`。网关没有独立 HEALTHCHECK，仍需实际 HTTP 检查。

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3010/
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3010/api/v1/auth/me
```

两项预期分别为 `200`、`401`；第二项验证未登录访问会被拒绝。`/health` 是容器内后端接口，不是公网路由；如需单独检查：

```bash
docker compose exec -T ai-tutor node -e "fetch('http://127.0.0.1:8787/health').then(async r => { console.log(await r.text()); process.exit(r.ok ? 0 : 1); }).catch(() => process.exit(1))"
```

只查看允许公开的模型配置，不打印完整 `docker inspect` 或 `runtime.env`：

```bash
docker compose exec -T ai-tutor node -e 'for (const k of ["LLM_MODEL", "LLM_BASE_URL", "AUTH_COOKIE_SECURE"]) console.log(k + "=" + process.env[k])'
```

排错时可本机查看应用日志与 systemd 状态，分享前先脱敏：

```bash
docker compose logs --tail=80 ai-tutor gateway
sudo journalctl -u cpolar --since '10 minutes ago' --no-pager
```

当前公网地址从 cpolar 管理入口的“状态 → 在线隧道列表”读取。不要依赖 `127.0.0.1:4040/api/tunnels` 返回地址：本次实际查询得到过 HTTP 200 空响应。日志里的历史 URL 也不等于仍在线的地址。

## 修改配置与更新应用

本节命令会影响正在运行的服务，安排在可短暂中断的时间执行。不要在这台主机直接运行仓库的 `deploy/docker/run.sh`：它按独立单容器布局发布端口，不能替代当前 Compose 网关和现有 bind mount。

### 修改模型地址或模型名

```bash
cd /data1/ai-tutor
sudoedit config/runtime.env
docker compose up -d --no-deps --force-recreate --wait ai-tutor
docker compose exec -T gateway nginx -t
docker compose exec -T gateway nginx -s reload
```

修改 `LLM_MODEL`、`LLM_BASE_URL`、`LLM_API_KEY` 时保留其他值及文件 `0600` 权限。使用 `up` 重建容器才能加载新的环境值，单纯 `docker compose restart` 不会更新环境变量。应用重建后重载 Nginx，使上游容器名重新解析。Compose 中的 `AUTH_COOKIE_SECURE=true` 优先于环境文件，不能只通过修改环境文件将它关闭。

### 发布新镜像或回滚应用镜像

先按[Docker 构建说明](deploy-docker.md)准备新镜像，保留旧标签；再编辑 `compose.yaml` 中应用的 `image`，执行上一节的重建、等待健康和网关重载命令。登录必需与对话入库须使用同一版前后端镜像；外部客户端也需更新登录、Cookie 与自定义请求头。现有 `AUTH_DATABASE_PATH=/app/data/auth.sqlite` 自动初始化 `tutoring_conversations`、`tutoring_messages`，并在首次对话时增加 `tutoring_durable_commits`，不新增必填配置；旧历史导入及重启恢复见[底座说明](durable-conversations.md)。不要改变 `./data:/app/data` 挂载，不要删除数据目录；认证库备份现在也覆盖已保存的题目、图片和回答。

回滚应用时将 `image` 改回经过确认的旧标签，沿用现有网关和 HTTPS 配置。旧应用必须兼容当前数据库结构；恢复旧数据库会丢失备份后的写入，不应作为普通镜像回滚操作。`compose.before-cpolar-20261026.yaml` 属于旧的内网直连布局，不能在网关仍占用主机端口时直接替换启动。

### 修改 Nginx 配置

bind mount 指向单个配置文件，编辑器可能通过替换文件 inode 保存；仅在原容器内 reload 可能仍读到旧文件。因此先对主机上的新文件检查语法，再重建网关以刷新挂载：

```bash
cd /data1/ai-tutor
sudoedit config/nginx-cpolar.conf
docker run --rm --network ai-tutor_default \
  -v /data1/ai-tutor/config/nginx-cpolar.conf:/etc/nginx/conf.d/default.conf:ro \
  nginx:alpine nginx -t
docker compose up -d --no-deps --force-recreate --wait gateway
```

语法检查失败时不要执行最后一条命令。必须保留流式设置、上传限制和限流；不要将 API 上游误改成主机上的其他 `8787` 服务。

## 切换固定域名

当前已完成固定域名预留：账号中的记录为 `China VIP / aitutor`，描述为 `AI Tutor 学习项目固定入口`。服务器私有配置中，`ai-tutor` 隧道设置 `region: cn_vip` 与 `subdomain: aitutor`，保留原有认证信息和转发目标。两次启动穿透进程均返回同一固定地址；不要恢复为不含 `subdomain` 的随机隧道配置。

如需以后更换名称，登录 [cpolar 控制台](https://dashboard.cpolar.com/) → “预留” → “保留二级子域名”，先成功保留新名称与区域，再修改隧道；不要猜测一个名称直接使用。

然后在本机 cpolar 管理入口编辑 `ai-tutor` 隧道，选择“二级子域名”，填入已保留的名称及匹配区域。保留本地目标 `127.0.0.1:3010`、HTTPS 和关闭请求检查的设置。需要直接编辑配置时，只修改现有文件的对应隧道，保留账号认证字段及其他隧道；不要用不含认证信息的示例文件覆盖它。

直接编辑配置后重启服务：

```bash
sudoedit /usr/local/etc/cpolar/cpolar.yml
sudo systemctl restart cpolar
systemctl is-active cpolar
```

从在线隧道列表确认新 URL，再检查页面、账号登录和实际解题。域名变化后需要在新域名重新登录，旧域名的 Cookie 不会自动迁移。专业套餐的自定义域名还涉及域名预留、DNS 和对应区域要求，不等同于上述二级子域名操作；参见 [cpolar 官方文档](https://www.cpolar.com/docs)。

本机 `cpolar.service` 当前承载学习项目；小 D 助手使用独立的 `cpolar-pi-durable.service` 与私有配置。只修改学习项目域名时，仅重启本节的 `cpolar` 服务，无需重建业务容器，也不要重启助手的穿透进程。域名变更不要求更换账号密码或恢复数据库。


## 数据与配置备份

认证库和学习库必须一起保存。运行中只复制 `.sqlite` 主文件可能丢失 WAL 中的数据；本机采用停写后归档整个数据目录的方式。以下命令会短暂停止网关与应用，不停止 cpolar，不删除任何数据；归档包含账号/模型/穿透认证秘密，应存放在仓库之外并限制访问。

```bash
(
  set -eu
  cd /data1/ai-tutor
  backup_dir=/data1/ai-tutor/backups
  sudo install -d -m 0700 "$backup_dir"
  backup="$backup_dir/ai-tutor-$(date +%Y%m%d-%H%M%S).tar.gz"
  trap 'docker compose up -d --wait' EXIT
  docker compose stop gateway ai-tutor
  sudo tar -czf "$backup" \
    -C /data1/ai-tutor compose.yaml config data \
    -C /usr/local/etc cpolar
  sudo chmod 0600 "$backup"
  printf '备份文件：%s\n' "$backup"
)
```

恢复前检查归档内容和时间，停止写入并先保留当前数据副本；同时恢复两个库及匹配配置，不要覆盖仍运行的 SQLite 文件。若需要保留备份后的新增数据，应先制定合并方案，不能直接恢复旧归档。上面是停机归档方案；本次登录与对话存储版本采用 SQLite 在线备份并完成完整性检查，详见文末。尚未执行备份恢复或灾难恢复演练。

## 公网验收与排错

以下使用当前固定域名验收；以后变更域名时，同步更新 `PUBLIC_URL`：

```bash
PUBLIC_URL=https://aitutor.vip.cpolar.cn
curl -fsS -o /dev/null -w '%{http_code}\n' "$PUBLIC_URL/"
curl -sS -o /dev/null -w '%{http_code}\n' "$PUBLIC_URL/api/v1/auth/me"
```

预期同样为 `200` 和 `401`。以下是登录与对话持久化版本部署后的验收步骤，未计入文末历史记录：浏览器打开公网主页，完成登录、查看账号，再提交一道不含真实学生资料的题目；从“历史”恢复并追问，点击“新题”后确认旧历史仍在，最后退出。下列真实模型检查会消耗调用额度。先导出已有账号的 `AUTH_USERNAME`、`AUTH_PASSWORD`，用私有 Cookie jar 登录，再调用对话：

```bash
COOKIE_JAR=$(mktemp)
CHAT_HEADERS=$(mktemp)
: "${AUTH_USERNAME:?Export AUTH_USERNAME}"
: "${AUTH_PASSWORD:?Export AUTH_PASSWORD}"
node -e 'process.stdout.write(JSON.stringify({username: process.env.AUTH_USERNAME, password: process.env.AUTH_PASSWORD}))' |
  curl --fail-with-body -c "$COOKIE_JAR" "$PUBLIC_URL/api/v1/auth/login" \
    -H 'Content-Type: application/json' \
    -H 'X-Requested-With: ai-tutor' \
    --data-binary @-
curl -N --fail-with-body "$PUBLIC_URL/api/v1/tutoring/chat" \
  -b "$COOKIE_JAR" -D "$CHAT_HEADERS" \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-With: ai-tutor' \
  --data '{"messages":[{"role":"user","content":"请分两步解方程 x + 1 = 3，并给出答案。"}]}'
CONVERSATION_ID=$(awk 'tolower($1)=="x-conversation-id:" {gsub("\r", "", $2); print $2}' "$CHAT_HEADERS")
curl --fail-with-body -b "$COOKIE_JAR" "$PUBLIC_URL/api/v1/tutoring/conversations"
curl --fail-with-body -b "$COOKIE_JAR" "$PUBLIC_URL/api/v1/tutoring/conversations/$CONVERSATION_ID"
rm -f "$COOKIE_JAR" "$CHAT_HEADERS"
```

对话响应应包含 `X-Conversation-Id`；完成后列表应包含该对话，详情应有用户消息和助手答案。后续请求携带该 ID 和仅本轮 user，示例见[辅导 API](api.md#direct-chat)。检查未登录、缺少自定义头、失败或取消不保存，以及另一账户读不到该对话；这些新契约检查需在联合升级后执行。

| 现象 | 检查方向 |
|---|---|
| 固定公网入口不可访问 | 核对账号仍保留 `China VIP / aitutor`、隧道 `subdomain/region` 匹配，再检查 cpolar 服务与内网首页 |
| 502、连接拒绝 | 检查应用健康、网关状态和 `127.0.0.1:3010`；应用重建后检查 Nginx 上游解析 |
| 内网 HTTP 登录后仍未登录 | 改用公网 HTTPS；不要为此关闭 Secure Cookie |
| 页面能打开但模型调用失败 | 检查运行容器中的模型地址、主机到模型网关的连通性、密钥及额度；不要只查看开发机 `.env` |
| 429 | 区分网关共享频率限制、应用 `RATE_LIMITED` 和 `LLM_DAILY_LIMIT`；不要通过重启或清库重置每日计数 |
| 约 180 秒后中断 | Next 自身代理超时不受 Nginx 300 秒配置延长；检查模型耗时 |
| 回复全部完成后才显示 | 检查网关及其他代理的缓冲/压缩设置，响应应保留 `no-store, no-transform` |
| 词汇或录音不可用 | 检查独立 Lexarbor 服务及其与应用的 Docker 网络连通性 |

### 已执行的验证（历史记录）

以下保留原镜像与当时实际执行的记录，均不作为登录必需、对话入库及按用户恢复历史的新契约验收结论。

2026-10-26，使用真实公网 HTTPS 入口验证过首页、账户页、未登录请求返回 401、管理员登录/身份查询/退出返回 200，以及 Cookie 的 `Secure`、`HttpOnly`、`SameSite=Strict` 属性。浏览器从主页提交数学题后得到真实模型解答；另一次请求收到 16 个流式数据块，首块 2.626 秒、总耗时 4.990 秒，并保留 `Cache-Control: no-store, no-transform`。这些耗时仅是单次观测，不是性能保证。

最初文档整理只进行了只读状态核对，没有重启生产服务、升级或执行备份恢复。此后本轮固定域名切换仅重启 cpolar 穿透进程，没有重建应用或修改模型、账号与数据库配置。

固定域名下再次验证：首页和账户页正常，匿名身份查询 401；管理员登录/身份查询/退出均为 200，安全 Cookie 属性保留。浏览器发起的一次真实解题请求返回 200，收到 18 个流式数据块，首块 4.517 秒，总耗时 6.244 秒，答案为 `x=2`，响应保留 `no-store, no-transform`。助手也同时缩短为固定入口 <https://xiaod.vip.cpolar.cn>，已验证其独立登录与 WebSocket；两个项目使用独立穿透进程。

### 图片粘贴功能发布（2026-10-26）

16:26（Asia/Shanghai）将应用从 `ai-tutor:cf69040` 切换为 `ai-tutor:2ae1f83`。镜像从提交 `2ae1f83086e57900455a760c9f37ebe31924e6e8` 的 Git 归档构建，OCI revision 标签与提交一致，不包含开发机未提交文件。此次完整发布也包含线上旧版本之后已提交的多模型管理等更新，现有默认模型仍为 `gpt-6.1-sol`。

发布前 257 项回归测试全部通过，并使用生产数据库快照隔离试运行新镜像；试运行的后端健康、首页、匿名身份和模型目录状态分别为 `200/200/401/200`。通过 SQLite 在线备份 API 保存了两个数据库（包含 WAL 中已提交的数据），备份均通过 `PRAGMA quick_check`。服务器保留：

- `/data1/ai-tutor/backups/before-2ae1f83-20261026-042451/`：原 Compose、运行环境文件及两个数据库的一致快照，限制访问权限。
- `/data1/ai-tutor/releases/2ae1f83/deployment.json`：源码版本、镜像、备份路径、发布时刻与验收记录。
- `ai-tutor:cf69040`：上一版镜像；普通回滚只恢复原镜像配置并重建应用、重载网关，保留当前数据库。

切换后应用为 `healthy`，网关运行正常、cpolar 为 `active`，公网首页 `200`、匿名身份 `401`、模型目录 `200`。公网浏览器验证了文字粘贴、图片预览与移除、图片加文字发送：真实模型成功读取合成题图 `x / 2 + 3 = 7`，返回解答 `x = 8`，请求 `200`，响应保留 `Cache-Control: no-store, no-transform`。375px 宽度下追问图片预览和发送按钮正常，页面无横向溢出。试运行容器及临时数据库副本已清理。

发布沿用原数据库挂载、账号、运行环境文件、HTTPS Cookie 和模型连接配置；仅重建应用并重载 Nginx，未重启 cpolar、未修改网关或穿透配置。本次未执行备份恢复或生产回滚演练。

### 公式显示修复（2026-10-26）

16:58（Asia/Shanghai）发布 `ai-tutor:2ae1f83-math2`，17:00 完成公网验收。该镜像基于提交 `2ae1f83086e57900455a760c9f37ebe31924e6e8` 加本次尚未提交的公式修复补丁；不是一个新的 Git 提交。完整发布源码保留在 `/data1/ai-tutor/releases/2ae1f83-math2/`，其中 `deployment.json` 记录五个补丁文件的 SHA-256、镜像、配置备份及验收结果。

修复了两处根因：`remark-math` 未识别模型返回的 `\(…\)`、`\[…\]`；页面 KaTeX 样式为 `0.18.7`，而 `rehype-katex` 实际使用 `0.16.47`，导致框选公式边框宽度异常。现在兼容这两种分隔符，保留代码块与行内代码原文，并将直接 KaTeX 依赖锁定为 `0.16.47`，新增渲染器与样式版本一致性测试。

8 项前端专项测试加原有 257 项测试，共 265 项全部通过；类型检查和生产构建通过。公网首页、匿名身份和模型目录分别为 `200/401/200`，应用为 `healthy`。在更新后的公网页面注入截图对应的验收文本，8 处公式、5 处独立公式及 3 个框选边框均正确渲染，解析错误为 0；375px 页面无横向溢出，长公式在消息内部滚动。另一次未模拟接口的真实模型解题返回 `x=2`，6 处公式及框线正常，页面无错误提示。

配置备份为 `/data1/ai-tutor/backups/before-2ae1f83-math2-20261026-085836/`；上一稳定镜像 `ai-tutor:2ae1f83` 保留。该补丁未修改后端，发布前校验新旧镜像中的后端 JS 文件 SHA-256 一致；运行环境文件也逐字节一致。沿用现有数据库挂载、账号、模型、网关和穿透配置，普通镜像回滚不恢复数据库。本次未创建新的 Git 提交或推送。

### 登录必需与对话持久化发布（2026-10-26）

19:09（Asia/Shanghai）将应用从 `ai-tutor:2ae1f83-math2` 切换为 `ai-tutor:805de71-login-20261026-110304`，前后端使用同一镜像。源码基于提交 `805de7111a6b698aba0cd4392657db331dbf75ee` 加工作区已验收的未提交改动，未创建 Git 提交或推送。发布源码归档的 SHA-256 为 `fb81e921981ce05e5a01a6196f5110c6c4dcdf1e9e1c750b0e563ecde2175f30`，文件清单保留在服务器版本目录中。

发布前完成 290 项自动化测试、类型检查和生产构建，生产 Next 代理在根路径及 `/tutor` 子路径的 36 个场景通过。两个生产数据库通过 SQLite 在线备份 API 生成一致快照，并通过 `PRAGMA quick_check`。新镜像在快照上隔离启动后，健康接口、首页、模型目录均为 200，匿名身份、历史、识题、解题和问答请求均为 401；隔离检查没有增加模型调用。

生产切换后应用为 `healthy`，Nginx 配置检查和重载成功，cpolar 保持 `active`。沿用原运行环境文件和数据库挂载，原账号保留；两个数据库的完整性检查及认证库外键检查通过。认证库自动增加 `tutoring_conversations`、`tutoring_messages`，没有新增必填配置。

通过真实公网 HTTPS 创建普通 `user` 角色测试账号 `test_ai_20261026`，管理员接口返回 403；凭据单独交付，本文不记录密码。公网浏览器实测未登录时没有输入框，登录后可以问答；真实模型完成 `x + 7 = 12` 并回答 `x=5`，刷新后从“历史”恢复原问题和完整答复。接口详情返回两条消息，生产 SQLite 中也核实了相同会话、用户归属和两条已提交消息。退出后首页再次显示登录提示且没有输入框。Cookie 保留 `Secure`、`HttpOnly`、`SameSite=Strict`。

服务器保留：

- `/data1/ai-tutor/releases/805de71-login-20261026-110304/`：完整发布源码、`source-manifest.json`、`deployment.json`、构建日志与不含凭据的公网/浏览器验收结果。
- `/data1/ai-tutor/backups/before-805de71-login-20261026-110304/`：原 Compose、运行环境文件及两个数据库的在线备份，限制访问权限。
- `ai-tutor:2ae1f83-math2`：上一稳定镜像。普通镜像回滚保留当前数据；旧版会重新开放匿名解题，应明确知悉这一行为变化后再回滚。

本次仅重建应用并重载 Nginx，没有修改模型、网关或穿透配置，没有执行数据库恢复或生产回滚演练。此前文档中的匿名解题与仅浏览器内存对话记录均属旧版本历史，当前线上以本节为准。

相关资料：[账号与权限](auth.md) · [辅导 API](api.md) · [上线保护与数据管理](production-safeguards.md)。
