FROM node:22 AS builder

# ビルド対象の CPU アーキテクチャ（amd64 / arm64）。BuildKit・Podman が自動で設定する。
# tini は静的バイナリなのでアーキテクチャごとに別ファイルを取得する（無印の tini-static は amd64 専用）。
ARG TARGETARCH
ENV TINI_VERSION=v0.19.0
ADD https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static-${TARGETARCH} /tini-static
RUN chmod +x /tini-static

COPY ./ /app/

WORKDIR /app

# 依存を lockfile どおりに厳密インストール（devDependencies も含む）
RUN npm ci
# Prisma クライアントを生成（generated/prisma）。DB接続はしないが prisma.config.ts が
# env("DATABASE_URL") を読み込み時に検証するため、この1コマンド限りのダミー値を渡す（ランタイムには影響しない）。
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build?schema=public" node_modules/.bin/prisma generate
# アプリをビルド。
# react-router build は内部で NODE_ENV=production を立てるため、vite.config.ts が
# import する session-config.server.js の fail-fast（本番で SESSION_SECRET 必須）が
# ビルド時に発火する。SESSION_SECRET は Cookie 署名・暗号鍵の“実行時”専用値で
# ビルド出力には入らない（.server モジュール）ため、prisma generate の DATABASE_URL と
# 同じくこの1コマンド限りのダミーを渡す（ランタイムには影響しない。実値は実行時に注入）。
RUN SESSION_SECRET="build-time-dummy-not-used-at-runtime" node_modules/.bin/react-router build
# ビルド専用の devDependencies を削ぎ落とす。
# prisma / @prisma/config / dotenv は dependencies なので残り、起動時マイグレーションに使える。
RUN npm prune --omit=dev

FROM node:22-slim AS production

COPY --from=builder --chown=nonroot:nonroot /tini-static /tini-static

WORKDIR /app
USER node

COPY --from=builder --chown=node:node /app/node_modules/ ./node_modules
COPY --from=builder --chown=node:node /app/build ./build
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/prisma ./prisma
COPY --from=builder --chown=node:node /app/prisma.config.ts ./prisma.config.ts
# 本番サーバー本体（アクセスログを最エッジで記録）と、それが実行時に import する共有モジュール。
#   server.js は build バンドルの外（Node が直接実行）で動くため、import する plain JS を
#   イメージに含める必要がある。個別列挙は import 追加のたびにコピー漏れ→起動時
#   ERR_MODULE_NOT_FOUND を招いた実績があるため、app/utils の *.server.js を一括コピーする。
#   （現状: opensearch.server.js=OpenSearch送信 / access-log.server.js=エッジのアクセスログ整形。
#    .ts のサーバーモジュールは react-router build が build/ にバンドルするため対象外。）
COPY --from=builder --chown=node:node /app/server.js ./server.js
COPY --from=builder --chown=node:node /app/app/utils/*.server.js ./app/utils/
# 起動時にマイグレーションを適用してからサーバーを起動するためのエントリポイント
COPY --chown=node:node docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

# ランタイムで `prisma migrate deploy` → サーバー起動（DATABASE_URL は実行時に注入する）
ENTRYPOINT ["/tini-static", "--", "/app/docker-entrypoint.sh"]