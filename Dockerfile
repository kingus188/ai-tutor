# 单镜像部署：一个容器同时跑前端（对外 3000）和后端（容器内 127.0.0.1:8787）。
# 产物是纯 JS，没有原生依赖；应用内有用量保护，TLS 和边缘限流由容器外网关提供，
# 用法见 docs/deploy-docker.md。
#
# 基础镜像可用 --build-arg 覆盖，例如 Docker Hub 拉不动时：
#   docker build --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:24-alpine .
ARG BASE_IMAGE=node:22-bookworm-slim
# 子路径前缀（可选）：构建时 --build-arg BASE_PATH=/tutor 注入，默认空=根路径部署
ARG BASE_PATH=""

# ---- 构建阶段：npm ci + 编译 + 按 scripts/package.sh 的布局组装产物 ----
# 构建阶段固定跑在构建机的原生平台：产物是纯 JS，多架构构建时无需模拟器，
# 每个 CPU 架构只重复最终镜像层
FROM --platform=$BUILDPLATFORM ${BASE_IMAGE} AS build
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
ARG BASE_PATH
ENV NEXT_PUBLIC_BASE_PATH=${BASE_PATH}

# 先只拷 package.json 装依赖，源码变动时能命中层缓存
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN npm ci

COPY . .
RUN npm run build

# 组装出与发布包相同的目录结构（server/index.js + web standalone）
RUN mkdir -p /out/server /out/web \
 && cp apps/server/dist/index.js /out/server/index.js \
 && cp -R apps/web/.next/standalone/. /out/web/ \
 && mkdir -p /out/web/apps/web/.next \
 && cp -R apps/web/.next/static /out/web/apps/web/.next/static \
 && cp -R apps/web/public /out/web/apps/web/public \
 && find /out/web -name ".env*" -delete

# ---- 运行阶段：不带 node_modules，不带源码 ----
FROM ${BASE_IMAGE}
WORKDIR /app
ARG BASE_PATH
ENV NEXT_PUBLIC_BASE_PATH=${BASE_PATH}
COPY --from=build /out/server /app/server
COPY --from=build /out/web /app/web
COPY deploy/docker/entrypoint.mjs /app/entrypoint.mjs

ENV NODE_ENV=production
ENV AUTH_DATABASE_PATH=/app/data/auth.sqlite
ENV LEARNING_DATABASE_PATH=/app/data/learning.sqlite
VOLUME ["/app/data"]
EXPOSE 3000
# 前端和后端任一不可用（含 .env 缺必填项导致后端反复退出）都会转为 unhealthy
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "Promise.all([fetch('http://127.0.0.1:8787/health'),fetch('http://127.0.0.1:3000'+(process.env.NEXT_PUBLIC_BASE_PATH||'/'))]).then(([a,b])=>process.exit(a.ok&&b.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "/app/entrypoint.mjs"]
