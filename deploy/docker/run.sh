#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

IMAGE="${1:-ai-tutor:agent}"
NAME="${NAME:-ai-tutor}"
# Linux host networking, or container:<BFF name> to share its network namespace.
RUOYU_PORT="${RUOYU_PORT:-}"
RUOYU_ARGS=()
if [ -n "$RUOYU_PORT" ]; then
  NETWORK_MODE="${NETWORK_MODE:-bridge}"
  RUOYU_ARGS=(-p "${RUOYU_PORT}:${RUOYU_PORT}" -e "RUOYU_COMPAT_PORT=${RUOYU_PORT}")
else
  NETWORK_MODE="${NETWORK_MODE:-host}"
fi
if [ ! -f .env ]; then
  echo "Missing .env: configure the model and DATABASE_URL before starting the Agent API." >&2
  exit 1
fi
if ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?DATABASE_URL=["'\'']?postgres(ql)?://' .env; then
  echo "Missing DATABASE_URL in .env: the Agent API stores all data in PostgreSQL." >&2
  exit 1
fi

docker run -d --name "$NAME" --restart unless-stopped \
  --network "$NETWORK_MODE" \
  ${RUOYU_ARGS[@]+"${RUOYU_ARGS[@]}"} \
  --env-file .env \
  "$IMAGE"
echo "Started ${NAME}. Agent API is private; no web port is published."
