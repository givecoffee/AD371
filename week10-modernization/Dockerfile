# One image for all three Node services; compose picks the entry point. Node 26 runs the
# TypeScript sources directly (type stripping), so there's no build step to get wrong.
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS deps
WORKDIR /app
RUN npm install -g pnpm@10.28.0 && npm cache clean --force
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY services ./services
USER node
EXPOSE 3000
CMD ["node", "services/legacy/main.ts"]
