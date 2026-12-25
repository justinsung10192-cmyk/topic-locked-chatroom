# 建置 context 為 repo 根目錄：docker build -f apps/api/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @tlc/shared build \
 && pnpm --filter @tlc/security build \
 && pnpm --filter @tlc/moderation build \
 && pnpm --filter @tlc/ai-adapter build \
 && pnpm --filter @tlc/api build
RUN pnpm --filter @tlc/api deploy --prod /prod

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /prod ./
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
