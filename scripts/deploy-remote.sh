#!/usr/bin/env bash
# 本番サーバー上で実行されるデプロイスクリプト（GitHub Actions の release ワークフローが
# SSH 経由で呼ぶ）。rootless Podman + Quadlet（space.kube）前提。
#
#   使い方: deploy-remote.sh <image> <registry-user> < <registry-token>
#   前提  : 同じディレクトリの incoming/ に space-pod.yml（image 置換済み）と space.kube が置かれていること。
set -euo pipefail

IMAGE="$1"
REGISTRY_USER="$2"
DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd"
SERVICE="space.service"
# SSH の非対話セッションでは未設定のことがある（systemctl --user に必要）。
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

if [ ! -f "$DIR/space-env.yml" ]; then
  echo "[deploy] $DIR/space-env.yml がありません。space-env.example.yml を元に作成してください。" >&2
  exit 1
fi

# 先に pull しておき、停止時間を再起動の分だけにする。トークンは標準入力から受け取る。
REGISTRY="${IMAGE%%/*}"
podman login "$REGISTRY" --username "$REGISTRY_USER" --password-stdin
trap 'podman logout "$REGISTRY" >/dev/null 2>&1 || true' EXIT
podman pull "$IMAGE"

# 定義ファイルを入れ替える（直前の版は .prev として残す）。
[ -f "$DIR/space-pod.yml" ] && cp -p "$DIR/space-pod.yml" "$DIR/space-pod.yml.prev"
install -m 644 "$DIR/incoming/space-pod.yml" "$DIR/space-pod.yml"
install -D -m 644 "$DIR/incoming/space.kube" "$UNIT_DIR/space.kube"

systemctl --user daemon-reload
systemctl --user restart "$SERVICE"

# 起動確認（DB 起動待ち＋マイグレーションがあるので最大 3 分待つ）。
for i in $(seq 1 36); do
  if curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3000/; then
    echo "[deploy] OK: $IMAGE が起動しました。"
    exit 0
  fi
  sleep 5
done

echo "[deploy] アプリが応答しません。直近のログ:" >&2
systemctl --user status "$SERVICE" --no-pager >&2 || true
podman logs --tail 50 space-pod-space-app >&2 || true
exit 1
