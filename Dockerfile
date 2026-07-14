FROM node:22 AS builder

ENV TINI_VERSION=v0.19.0
ADD https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static /tini-static
RUN chmod +x /tini-static

COPY ./ /app/

WORKDIR /app

RUN npm install -y
RUN node_modules/.bin/react-router build

FROM node:22-slim AS production

COPY --from=builder --chown=nonroot:nonroot /tini-static /tini-static

WORKDIR /app
USER node

COPY --from=builder --chown=node:node /app/node_modules/ ./node_modules
COPY --from=builder --chown=node:node /app/build ./build
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/prisma ./prisma
COPY --from=builder --chown=node:node /app/prisma.config.ts ./prisma.config.ts

ENTRYPOINT ["/tini-static", "--", "/app/node_modules/.bin/react-router-serve", "/app/build/server/index.js"]