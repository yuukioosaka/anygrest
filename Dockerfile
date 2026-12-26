# syntax=docker/dockerfile:1
# anygrest server image.
#
#   docker build -t anygrest .
#   docker run -p 3000:3000 -e DATABASE_URL=postgres://authenticator:authenticator@host.docker.internal/app anygrest
#
# DATABASE_URL / JWT_SECRET / PORT / ANYGREST_DEBUG / MAX_ROWS / MAX_BODY_BYTES
# / ANYGREST_SCHEMA / PGRST_DB_TX_ROLLBACK_ALL / PGRST_DB_TX_ALLOW_OVERRIDE are
# read from the environment at startup (see docker/server.ts).

FROM node:26-alpine AS build
WORKDIR /app

# Install all dependencies (including devDependencies) so TypeScript can build.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.base.json ./
COPY src ./src
COPY docker ./docker
# `hono` is a devDependency (the npm package needs no framework); it is already
# installed by `npm ci` above and is only used to compile the Docker launcher.
RUN npx tsc --ignoreConfig docker/server.ts --outDir dist-docker --rootDir . --module nodenext --moduleResolution nodenext --target es2022 --strict --skipLibCheck --declaration false \
    && npm run build

# Production dependencies only, with optional native drivers built for Alpine.
FROM node:26-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# The Docker launcher (docker/server.ts) imports @hono/node-server, which the
# npm package keeps in devDependencies so the published package depends only on
# knex. Install the exact version the lockfile resolves in a scratch directory
# (`npm install` in /app would prune the dev-only package) and copy it into the
# production tree.
RUN version="$(node -p 'const p=require("./package-lock.json").packages["node_modules/@hono/node-server"]; p && p.version')" \
    && test -n "$version" \
    && mkdir -p /tmp/hono \
    && cd /tmp/hono \
    && npm init -y >/dev/null \
    && npm install --omit=dev --no-audit --no-fund "@hono/node-server@$version" >/dev/null \
    && cp -R node_modules/@hono /app/node_modules/@hono \
    && cp -R node_modules/hono /app/node_modules/hono

FROM node:26-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The launcher imports ../src/*, so it sits next to the compiled src tree.
COPY --from=build /app/dist-docker/docker ./dist/docker
COPY package.json ./

# Run as an unprivileged user.
RUN addgroup -S anygrest && adduser -S -G anygrest anygrest
USER anygrest

EXPOSE 3000

CMD ["node", "dist/docker/server.js"]
