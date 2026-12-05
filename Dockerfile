ARG BASE_IMAGE=node:22-bookworm-slim
FROM --platform=$BUILDPLATFORM ${BASE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/
RUN npm ci
COPY . .
RUN npm run build

FROM ${BASE_IMAGE}
WORKDIR /app
COPY --from=build /repo/apps/server/dist/index.js /app/server/index.js
# The one-off SQLite import for the cutover (docs/migration.md).
COPY --from=build /repo/apps/server/dist/migrate.js /app/server/migrate.js
COPY --from=build /repo/apps/server/dist/backfill-titles.js /app/server/backfill-titles.js
ENV NODE_ENV=production
ENV HOST=127.0.0.1
ENV PORT=8787
# All online state lives in PostgreSQL (DATABASE_URL); the container keeps no data.
# No published web port: use a shared network namespace with the trusted caller.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const host=process.env.HOST; const address=host.includes(':')?'['+host+']':host; fetch('http://'+address+':'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
