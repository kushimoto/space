#!/bin/sh
# コンテナ起動時に未適用のマイグレーションだけを適用してからサーバーを起動する。
# （ビルド時はDBが無いためマイグレーションできない。適用はランタイムに行うのが正しい）
set -e
cd /app

# DBが起動しきっていない場合に備えてリトライ（最大 ~60s）。
# `migrate deploy` は未適用分のみ適用する冪等な操作。
n=0
until node_modules/.bin/prisma migrate deploy; do
  n=$((n + 1))
  if [ "$n" -ge 12 ]; then
    echo "[entrypoint] prisma migrate deploy がリトライ上限で失敗しました。DATABASE_URL とDB到達性を確認してください。" >&2
    exit 1
  fi
  echo "[entrypoint] DB未準備の可能性。5秒後に再試行します ($n/12)..." >&2
  sleep 5
done

echo "[entrypoint] マイグレーション適用完了。サーバーを起動します。"
# exec で置き換えることで tini がシグナルを正しく node へ伝搬できる。
# アクセスログを最エッジで記録する専用サーバー（server.js）を起動する。
exec node server.js
