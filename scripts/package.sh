#!/usr/bin/env bash
# 编译并打包成可直接部署的发布包：release/ai-tutor-<版本>.tar.gz
# 发布包里只有编译好的 JS，服务器上只需要 Node，不需要 npm install。
#
# 用法：npm run package
# 前端的 /api 转发地址在编译时写死，默认 http://127.0.0.1:8787（前后端部署在同一台机器）。
# 后端在别的机器时：API_ORIGIN=http://10.0.0.2:8787 npm run package
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(date +%Y%m%d-%H%M)-$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"
NAME="ai-tutor-$VERSION"
OUT="release/$NAME"
export API_ORIGIN="${API_ORIGIN:-http://127.0.0.1:8787}"

echo "==> 版本 ${VERSION}，前端 /api 转发到 ${API_ORIGIN}"

echo "==> 安装依赖、类型检查、测试"
npm ci
npm run typecheck
npm test

echo "==> 编译"
npm run build

echo "==> 组装 ${OUT}"
rm -rf "$OUT"
mkdir -p "$OUT/server" "$OUT/web"

# 后端：单个文件，依赖都已打进去
cp apps/server/dist/index.js "$OUT/server/index.js"

# 前端：standalone 输出（自带最小 node_modules），静态资源需要手动复制进去
cp -R apps/web/.next/standalone/. "$OUT/web/"
mkdir -p "$OUT/web/apps/web/.next"
cp -R apps/web/.next/static "$OUT/web/apps/web/.next/static"
cp -R apps/web/public "$OUT/web/apps/web/public"
# standalone 会带上构建机上的 .env 等文件，发布包里不能有
find "$OUT/web" -name ".env*" -delete

cp .env.example "$OUT/.env.example"
cp -R deploy "$OUT/deploy"
cp docs/deploy.md "$OUT/DEPLOY.md"
echo "$VERSION" > "$OUT/VERSION"

# macOS 的 tar 默认会写入扩展属性，Linux 上解压时会刷出大量 LIBARCHIVE.xattr 警告
if [[ "$(uname)" == "Darwin" ]]; then
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "release/$NAME.tar.gz" -C release "$NAME"
else
  tar -czf "release/$NAME.tar.gz" -C release "$NAME"
fi
echo "==> 完成：release/${NAME}.tar.gz（$(du -h "release/$NAME.tar.gz" | cut -f1)）"
