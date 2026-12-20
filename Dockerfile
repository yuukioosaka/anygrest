# syntax=docker/dockerfile:1
# anygrest server image.
#
#   docker build -t anygrest .
#   docker run -p 3000:3000 -e DATABASE_URL=postgres://authenticator:authenticator@host.docker.internal/app anygrest
#
# DATABASE_URL / JWT_SECRET / PORT / ANYGREST_DEBUG / MAX_ROWS / MAX_BODY_BYTES
# / ANYGREST_SCHEMA / PGRST_DB_TX_ROLLBACK_ALL / PGRST_DB_TX_ALLOW_OVERRIDE are
# read from the environment at startup (see src/server.ts).

FROM node:26-alpine AS build
WORKDIR /app

# Install all dependencies (including devDependencies) so TypeScript can build.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.base.json ./
COPY src ./src
RUN npm run build

# Production dependencies only, with optional native drivers built for Alpine.
FROM node:26-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Run as an unprivileged user.
RUN addgroup -S anygrest && adduser -S -G anygrest anygrest
USER anygrest

EXPOSE 3000

CMD ["node", "dist/src/server.js"]
