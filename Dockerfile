ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE} AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
ENV EVALS_DATA_DIR=/data
ENV EVALS_API_PORT=4320
ENV EVALS_UI_PORT=4320
COPY --from=build /app /app
RUN mkdir -p /data && node packages/cli/dist/cli.js init /data
VOLUME ["/data"]
EXPOSE 4320
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4320/api/health >/dev/null || exit 1
CMD ["sh", "-c", "node packages/cli/dist/cli.js init /data >/dev/null && exec node packages/cli/dist/cli.js serve --data-dir /data --port 4320 --host 0.0.0.0"]
