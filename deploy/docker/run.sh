#!/usr/bin/env bash
# 单镜像启动脚本。密钥只放仓库根目录的 .env（已在 .gitignore 里），
# 不要写进本脚本或镜像。用法：
#   deploy/docker/run.sh [镜像]     # 默认 ai-tutor:single（本地构建名）
#   PORT=8080 deploy/docker/run.sh ghcr.io/kingus188/ai-tutor:0.1.0
#   RUOYU_PORT=8788 deploy/docker/run.sh ...   # 同时发布 Ruoyu 兼容接口，.env 里需配 RUOYU_COMPAT_ALLOWED_IPS
set -euo pipefail
cd "$(dirname "$0")/../.."

IMAGE="${1:-ai-tutor:single}"
NAME="${NAME:-ai-tutor}"
PORT="${PORT:-3000}"
AUTH_VOLUME="${AUTH_VOLUME:-${NAME}-data}"
# 可选：Ruoyu BFF 兼容接口的端口，容器内外同号；不设置则不发布
RUOYU_PORT="${RUOYU_PORT:-}"
RUOYU_ARGS=()
if [ -n "$RUOYU_PORT" ]; then
  RUOYU_ARGS=(-p "${RUOYU_PORT}:${RUOYU_PORT}" -e "RUOYU_COMPAT_PORT=${RUOYU_PORT}")
fi

if [ ! -f .env ]; then
  echo "缺少 .env：先执行 cp .env.example .env 并填好 LLM_API_KEY 等配置" >&2
  exit 1
fi

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
  -p "${PORT}:3000" \
  ${RUOYU_ARGS[@]+"${RUOYU_ARGS[@]}"} \
  --env-file .env \
  -v "${AUTH_VOLUME}:/app/data" \
  -e AUTH_DATABASE_PATH=/app/data/auth.sqlite \
  -e LEARNING_DATABASE_PATH=/app/data/learning.sqlite \
  "$IMAGE" >/dev/null

echo "已启动 ${NAME}（${IMAGE}），端口 ${PORT}，等待健康检查..."
for _ in $(seq 1 15); do
  status="$(docker inspect --format '{{.State.Health.Status}}' "$NAME" 2>/dev/null || echo starting)"
  if [ "$status" = "healthy" ]; then
    echo "healthy ✓  http://localhost:${PORT}"
    [ -n "$RUOYU_PORT" ] && echo "Ruoyu 兼容接口 http://<本机IP>:${RUOYU_PORT}/（仅 RUOYU_COMPAT_ALLOWED_IPS 可访问）"
    exit 0
  fi
  if [ "$status" = "unhealthy" ]; then
    echo "unhealthy ✗  常见原因是 .env 缺必填项，看日志：docker logs ${NAME}" >&2
    exit 1
  fi
  sleep 2
done
echo "仍在启动中，稍后 docker ps 查看状态"
