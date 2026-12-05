#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
NAME="ai-tutor-$VERSION"
OUT="release/$NAME"

npm ci
npm run typecheck
npm test
npm run format:check
npm run build
npm run verify:public-api

mkdir -p release
# Refuse to reuse a directory that might contain files from an older web build.
mkdir "$OUT"
mkdir "$OUT/server" "$OUT/deploy"
cp apps/server/dist/index.js "$OUT/server/index.js"
cp apps/server/dist/migrate.js "$OUT/server/migrate.js"
cp apps/server/dist/backfill-titles.js "$OUT/server/backfill-titles.js"
cp .env.example "$OUT/.env.example"
cp deploy/ai-tutor-server.service "$OUT/deploy/"
cp docs/deploy.md "$OUT/DEPLOY.md"
cp docs/migration.md "$OUT/MIGRATION.md"
printf '%s\n' "$VERSION" > "$OUT/VERSION"
if [[ "$(uname)" == "Darwin" ]]; then
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "release/$NAME.tar.gz" -C release "$NAME"
else
  tar -czf "release/$NAME.tar.gz" -C release "$NAME"
fi
echo "Created release/${NAME}.tar.gz"
