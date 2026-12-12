FROM node:22-alpine AS base
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json
RUN pnpm install --frozen-lockfile
COPY packages/shared-types packages/shared-types
COPY apps/web apps/web

FROM base AS development
WORKDIR /workspace/apps/web
CMD ["pnpm", "dev"]

FROM base AS builder
ENV NEXT_STANDALONE=1
RUN pnpm --dir apps/web build

FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0
COPY --from=builder --chown=node:node /workspace/apps/web/.next/standalone ./
COPY --from=builder /workspace/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /workspace/apps/web/public ./apps/web/public
USER node
CMD ["node", "apps/web/server.js"]
