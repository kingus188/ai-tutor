#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

IMAGE="${1:-ai-tutor:agent}"
NAME="${NAME:-ai-tutor}"
# Linux host networking, or container:<BFF name> to share its network namespace.
NETWORK_MODE="${NETWORK_MODE:-host}"
# Retain an explicitly configured former volume name during upgrades.
DATA_VOLUME="${DATA_VOLUME:-${AUTH_VOLUME:-${NAME}-data}}"

if [ ! -f .env ]; then
  echo "Missing .env: configure the model before starting the Agent API." >&2
  exit 1
fi

docker run -d --name "$NAME" --restart unless-stopped \
  --network "$NETWORK_MODE" \
  --env-file .env \
  -v "${DATA_VOLUME}:/app/data" \
  -e AGENT_DATABASE_PATH=/app/data/learning.sqlite \
  "$IMAGE"
echo "Started ${NAME}. Agent API is private; no web port is published."
