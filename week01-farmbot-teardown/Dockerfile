# One image for sensor, worker, API and the ACL check; compose picks the command.
# Node runs the TypeScript directly (type stripping), so only the dashboard
# needs a build step.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN npx vite build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src/shared ./src/shared
COPY src/sensor ./src/sensor
COPY src/worker ./src/worker
COPY src/api ./src/api
COPY src/acl-check ./src/acl-check
COPY --from=web /app/dist/web ./dist/web
USER node
