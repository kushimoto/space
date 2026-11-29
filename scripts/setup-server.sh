#!/usr/bin/env bash
# 本番サーバー上で 1 回だけ実行する初期セットアップ（scripts/bootstrap-deploy.sh が SSH 経由で呼ぶ）。
#
#   ~/containers/space/space-env.yml（シークレット入りの ConfigMap。Git 管理外）を自動生成する。
#     - 稼働中のコンテナ space-pod-space-app があれば、その環境変数をそのまま引き継ぐ
#       （X のトークン・SESSION_SECRET・VAPID 鍵は変えると利用者に影響するため維持する）
#     - LiveKit のシークレットは必ず新規生成する（旧値は開発用の値と同じで、リポジトリに載っているため）
#     - 無い値（新規サーバーなど）は生成する。X のトークンだけは生成できないので空のまま警告する
#   あわせて linger を有効化する（ログアウト後もユーザーサービスを動かす）。
#
#   使い方: setup-server.sh [--force]    # --force: 既存の space-env.yml を作り直す（旧版は .bak に退避）
set -euo pipefail

DIR="${SPACE_DIR:-$HOME/containers/space}"
OUT="$DIR/space-env.yml"
APP_CONTAINER="${SPACE_APP_CONTAINER:-space-pod-space-app}"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

rand_hex() { # $1 = バイト数
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

mkdir -p "$DIR/data/db" "$DIR/data/opensearch"

if [ -f "$OUT" ] && [ "$FORCE" -eq 0 ]; then
  echo "[setup] $OUT は既にあります（作り直すなら --force）。そのまま使います。"
else
  declare -A ENV=()
  ORDER=()
  put() { [ -n "${ENV[$1]+x}" ] || ORDER+=("$1"); ENV[$1]="$2"; }

  # 1) 稼働中のアプリコンテナから現在の値を引き継ぐ（イメージ由来・実行環境由来の変数は除く）。
  if podman container exists "$APP_CONTAINER" 2>/dev/null; then
    echo "[setup] 稼働中の $APP_CONTAINER から現在の設定を引き継ぎます。"
    while IFS= read -r line; do
      key="${line%%=*}"; val="${line#*=}"
      case "$key" in
        ""|PATH|HOME|HOSTNAME|TERM|container|NODE_VERSION|YARN_VERSION|LIVEKIT_KEYS) continue ;;
      esac
      put "$key" "$val"
    done < <(podman inspect "$APP_CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}')
  else
    echo "[setup] $APP_CONTAINER が見つかりません。新規サーバーとして値を生成します。"
  fi

  # 2) 既定値（無い場合のみ）。
  default() { [ -n "${ENV[$1]:-}" ] || put "$1" "$2"; }
  default DATABASE_URL "postgresql://space:space@127.0.0.1:5432/space?schema=public"
  default LIVEKIT_API_KEY "spacekey"
  default LIVEKIT_HTTP_URL "http://localhost:7880"
  default OPENSEARCH_URL "http://127.0.0.1:9200"
  default OPENSEARCH_LOG_INDEX "space-logs"
  default SESSION_SECRET "$(rand_hex 32)"
  if [ -z "${ENV[SERVER_ADMIN_PASSWORD]:-}" ]; then
    put SERVER_ADMIN_PASSWORD "$(rand_hex 16)"
    echo "[setup] SERVER_ADMIN_PASSWORD を新規生成しました（$OUT を参照）。"
  fi
  if [ -z "${ENV[VAPID_PUBLIC_KEY]:-}" ] || [ -z "${ENV[VAPID_PRIVATE_KEY]:-}" ]; then
    echo "[setup] VAPID 鍵を生成します。"
    read -r vpub vpriv < <(podman run --rm docker.io/library/node:22-slim node -e '
      const c = require("crypto").createECDH("prime256v1"); c.generateKeys();
      const priv = Buffer.concat([Buffer.alloc(32), c.getPrivateKey()]).subarray(-32);
      console.log(c.getPublicKey("base64url"), priv.toString("base64url"));')
    put VAPID_PUBLIC_KEY "$vpub"; put VAPID_PRIVATE_KEY "$vpriv"
  fi
  default VAPID_SUBJECT "mailto:admin@example.com"

  # 3) LiveKit のシークレットは必ずローテーションする（次回の Pod 再起動＝デプロイ時に両コンテナへ反映）。
  lk_secret="$(rand_hex 32)"
  put LIVEKIT_API_SECRET "$lk_secret"
  put LIVEKIT_KEYS "${ENV[LIVEKIT_API_KEY]}: $lk_secret"
  echo "[setup] LiveKit のシークレットを新規生成しました。"

  # 4) 書き出し（値はすべて YAML の二重引用符文字列にする）。
  [ -f "$OUT" ] && cp -p "$OUT" "$OUT.bak.$(date +%Y%m%d%H%M%S)"
  umask 077
  tmp="$(mktemp "$DIR/.space-env.XXXXXX")"
  {
    echo "# 本番の環境変数（シークレット含む）。scripts/setup-server.sh が生成。Git に入れないこと。"
    echo "# 変更後は systemctl --user restart space.service で反映。"
    echo "apiVersion: v1"
    echo "kind: ConfigMap"
    echo "metadata:"
    echo "  name: space-env"
    echo "data:"
    for key in "${ORDER[@]}"; do
      val="${ENV[$key]}"; val="${val//\\/\\\\}"; val="${val//\"/\\\"}"
      printf '  %s: "%s"\n' "$key" "$val"
    done
  } > "$tmp"
  mv "$tmp" "$OUT"
  chmod 600 "$OUT"
  echo "[setup] $OUT を作成しました（${#ORDER[@]} 項目）。"

  missing=()
  for key in TWITTER_CLIENT_ID TWITTER_CLIENT_SECRET TWITTER_CALLBACK_URL LIVEKIT_WS_URL; do
    [ -n "${ENV[$key]:-}" ] || missing+=("$key")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "[setup] ⚠️ 自動生成できない値が未設定です。$OUT に追記してください: ${missing[*]}" >&2
  fi
fi

# ログアウト後もユーザーサービス（Quadlet）が動き続けるようにする。
if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
  loginctl enable-linger "$(id -un)" 2>/dev/null \
    && echo "[setup] linger を有効化しました。" \
    || echo "[setup] ⚠️ linger を有効化できませんでした。sudo loginctl enable-linger $(id -un) を実行してください。" >&2
fi
