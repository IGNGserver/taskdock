FROM node:24.18.0-bookworm-slim AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
COPY docs ./docs
COPY scripts ./scripts
COPY assets ./assets
RUN pnpm install --frozen-lockfile
ARG TASKDOCK_VERSION
RUN TASKDOCK_VERSION="$TASKDOCK_VERSION" pnpm -r --if-present build

FROM node:24.18.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Release builds inject these so /version can identify the exact bundle and
# diagnose a stale index/chunk pair in the field. Local builds keep "local".
ARG COMMIT_SHA=local
ARG BUILD_TIME=
ENV COMMIT_SHA=$COMMIT_SHA BUILD_TIME=$BUILD_TIME
RUN corepack enable
COPY --from=build /workspace/package.json /workspace/pnpm-lock.yaml /workspace/pnpm-workspace.yaml /workspace/.npmrc ./
COPY --from=build /workspace/apps ./apps
COPY --from=build /workspace/packages ./packages
RUN pnpm install --prod --frozen-lockfile && pnpm store prune
# The application only needs a writable temporary directory; never run the hub
# as root in the deployment image.
RUN chown -R node:node /app
USER node
STOPSIGNAL SIGTERM
EXPOSE 3000
CMD ["node", "apps/api/dist/main.js"]
