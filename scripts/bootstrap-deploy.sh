#!/usr/bin/env bash
# GitHub Actions デプロイの初期設定を、手元の PC から 1 コマンドで行う。
#
#   使い方: scripts/bootstrap-deploy.sh <ssh接続先> [オプション]
#     <ssh接続先>            普段サーバーに入るときの ssh の引数（例: kusshie@space.example.com や ~/.ssh/config の Host 名）
#     --public-host <host>   GitHub から見たサーバーのホスト名/IP（既定: ssh 設定の HostName）
#     --public-port <port>   GitHub から見た SSH ポート（既定: ssh 設定の Port）
#     --repo <owner/name>    作成する GitHub リポジトリ（既定: <ログイン中のユーザー>/<ディレクトリ名>）
#     --private              リポジトリを Private で作る（既定: Public）
#     --release              確認なしで最新タグも push する（＝そのまま初回デプロイ）
#     --force-secrets        登録済みのアプリのシークレットも、現在の本番の値で登録し直す
#
#   やること（どれも再実行して安全）:
#     1. GitHub リポジトリを作成し origin に設定（既に origin があればそれを使う）
#     2. デプロイ専用の SSH 鍵を生成
#     3. ansible/setup.yml でサーバーをセットアップ（Podman 導入・linger 有効化・デプロイ鍵の登録）
#     4. GitHub の Environment "production" に接続用の Secrets（DEPLOY_*）を登録
#     5. アプリのシークレット（X のトークンなど）を、現在の本番の値から GitHub の Secrets に登録
#     6. main を push。確認のうえ最新タグを push（＝デプロイ開始）
#
#   必要なもの: gh（`gh auth login` 済み）、ansible-core 2.16 以上（無ければ uv で代用）、
#               サーバーへ ssh で入れること（サーバー側は python3 が必要）。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

TARGET="" PUBLIC_HOST="" PUBLIC_PORT="" REPO="" VISIBILITY="--public" RELEASE=0 FORCE_SECRETS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --public-host) PUBLIC_HOST="$2"; shift 2 ;;
    --public-port) PUBLIC_PORT="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --private) VISIBILITY="--private"; shift ;;
    --release) RELEASE=1; shift ;;
    --force-secrets) FORCE_SECRETS=1; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    -*) echo "不明なオプション: $1" >&2; exit 2 ;;
    *) TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || { sed -n '2,23p' "$0"; exit 2; }

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { echo "エラー: $*" >&2; exit 1; }

command -v gh >/dev/null || die "gh CLI が必要です: https://cli.github.com/ （インストール後 gh auth login）"
# 新しめの OS（Python 3.12 以降）のサーバーは ansible-core 2.16 未満では操作できない。
# 手元の ansible が古い／無い場合は、uv があれば一時的に新しい ansible-core を使う。
ansible_ok() {
  command -v ansible-playbook >/dev/null || return 1
  local v; v="$(ansible-playbook --version | sed -nE '1s/.*[^0-9]([0-9]+)\.([0-9]+)\.[0-9]+.*/\1 \2/p')"
  set -- $v
  [ "${1:-0}" -gt 2 ] || { [ "${1:-0}" -eq 2 ] && [ "${2:-0}" -ge 16 ]; }
}
if ansible_ok; then
  ANSIBLE_PLAYBOOK=(ansible-playbook)
elif command -v uvx >/dev/null; then
  ANSIBLE_PLAYBOOK=(uvx --quiet --from ansible-core ansible-playbook)
else
  die "ansible-core 2.16 以上が必要です（例: pipx install ansible-core、または uv を入れておく）。"
fi
gh auth status >/dev/null 2>&1 || die "gh auth login を先に実行してください。"
[ -z "$(git status --porcelain)" ] || die "未コミットの変更があります。コミットしてから実行してください。"

# --- ssh 設定から接続情報を解決 ---
cfg="$(ssh -G "$TARGET")"
get() { awk -v k="$1" '$1==k{print $2; exit}' <<<"$cfg"; }
SSH_USER="$(get user)"
HOST="${PUBLIC_HOST:-$(get hostname)}"
PORT="${PUBLIC_PORT:-$(get port)}"
if [ -z "$PUBLIC_HOST" ]; then
  [ -z "$(get proxyjump)" ] || die "この接続先は ProxyJump 経由です。GitHub から直接届くホストを --public-host / --public-port で指定してください。"
  case "$HOST" in
    10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|127.*|localhost|*.local)
      die "$HOST は GitHub から届かないアドレスです。--public-host で公開ホスト名を指定してください。" ;;
  esac
fi

say "サーバーへの接続確認 ($TARGET)"
ssh -T "$TARGET" 'python3 --version' || die "ssh $TARGET で接続できない、または python3 がありません。"

# --- 1. リポジトリ ---
if git remote get-url origin >/dev/null 2>&1; then
  say "既存の origin を使用: $(git remote get-url origin)"
else
  [ -n "$REPO" ] || REPO="$(gh api user -q .login)/$(basename "$PWD")"
  say "GitHub リポジトリ $REPO を作成 (${VISIBILITY#--})"
  gh repo create "$REPO" "$VISIBILITY" --source . --remote origin
fi
REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"

# --- 2. デプロイ鍵 ---
say "デプロイ専用 SSH 鍵を生成"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
COMMENT="space-deploy@github-actions"
ssh-keygen -q -t ed25519 -N "" -C "$COMMENT" -f "$WORK/id_deploy"

# --- 3. サーバー側セットアップ（Ansible） ---
say "サーバーをセットアップ（Podman 導入・linger・デプロイ鍵の登録）"
# 接続先が user@host 形式でも ~/.ssh/config の Host 名でも通るよう、ホスト部とユーザーを分けて渡す。
"${ANSIBLE_PLAYBOOK[@]}" -i "${TARGET#*@}," -u "$SSH_USER" ansible/setup.yml \
  -e "{\"deploy_pubkey\": \"$(cat "$WORK/id_deploy.pub")\"}"

# --- 4. GitHub 側の Secrets ---
say "GitHub から見た接続先 $SSH_USER@$HOST:$PORT を確認"
ssh-keyscan -T 10 -p "$PORT" "$HOST" > "$WORK/known_hosts" 2>/dev/null
[ -s "$WORK/known_hosts" ] || die "ssh-keyscan が $HOST:$PORT に届きません。--public-host / --public-port を確認してください。"
# 生成した鍵で、公開側の経路から実際に入れることを確かめる。
ssh -i "$WORK/id_deploy" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o UserKnownHostsFile="$WORK/known_hosts" -o StrictHostKeyChecking=yes -F /dev/null \
    -p "$PORT" "$SSH_USER@$HOST" 'test -d ~/containers/space' \
  || die "デプロイ鍵で $SSH_USER@$HOST:$PORT に接続できませんでした。"

say "Environment 'production' に Secrets を登録 ($REPO)"
gh api -X PUT "repos/$REPO/environments/production" >/dev/null
gh secret set DEPLOY_HOST --env production --repo "$REPO" --body "$HOST"
gh secret set DEPLOY_USER --env production --repo "$REPO" --body "$SSH_USER"
gh secret set DEPLOY_PORT --env production --repo "$REPO" --body "$PORT"
gh secret set DEPLOY_SSH_KEY --env production --repo "$REPO" < "$WORK/id_deploy"
gh secret set DEPLOY_KNOWN_HOSTS --env production --repo "$REPO" < "$WORK/known_hosts"

# --- 5. アプリのシークレット ---
# 現在の本番の値を稼働中のコンテナから読み取り、GitHub の Secrets に登録する（値は画面に出さない）。
#   - 登録済みのものは触らない（--force-secrets で登録し直す）
#   - LIVEKIT_API_SECRET は引き継がず新規生成する（旧値は開発用の値と同じで、リポジトリに載っているため）
#   - コンテナに無い値は生成する。X のトークンだけは生成できないので入力を求める
# 一覧は ansible/group_vars/all.yml の space_env_secret_keys と合わせること。
SECRET_KEYS=(TWITTER_CLIENT_ID TWITTER_CLIENT_SECRET TWITTER_BEARER_TOKEN LIVEKIT_API_SECRET
             SESSION_SECRET SERVER_ADMIN_PASSWORD VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY)

say "アプリのシークレットを GitHub に登録"
registered="$(gh api "repos/$REPO/environments/production/secrets" --paginate -q '.secrets[].name')"
current="$(ssh -T "$TARGET" "podman inspect space-pod-space-app --format '{{range .Config.Env}}{{println .}}{{end}}'" 2>/dev/null || true)"
[ -n "$current" ] || echo "  稼働中のコンテナ space-pod-space-app が見つかりません。新規サーバーとして値を用意します。"
current_value() { awk -v k="$1" 'index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }' <<<"$current"; }
b64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }

# VAPID 鍵は公開鍵と秘密鍵の組なので、どちらかが無ければ両方を作る。
NEW_VAPID_PUBLIC="" NEW_VAPID_PRIVATE=""
if [ -z "$(current_value VAPID_PUBLIC_KEY)" ] || [ -z "$(current_value VAPID_PRIVATE_KEY)" ]; then
  openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/vapid.pem" 2>/dev/null
  NEW_VAPID_PUBLIC="$(openssl ec -in "$WORK/vapid.pem" -pubout -outform DER 2>/dev/null | tail -c 65 | b64url)"
  NEW_VAPID_PRIVATE="$(openssl ec -in "$WORK/vapid.pem" -outform DER 2>/dev/null | tail -c +8 | head -c 32 | b64url)"
fi

MISSING_SECRETS=()
for key in "${SECRET_KEYS[@]}"; do
  if [ "$FORCE_SECRETS" -eq 0 ] && grep -qx "$key" <<<"$registered"; then
    echo "  $key: 登録済み（そのまま）"
    continue
  fi
  val="$(current_value "$key")" how="現在の本番の値を引き継ぎ"
  case "$key" in
    LIVEKIT_API_SECRET) val="$(openssl rand -hex 32)" how="新規生成" ;;
    VAPID_PUBLIC_KEY)   [ -z "$NEW_VAPID_PUBLIC" ] || { val="$NEW_VAPID_PUBLIC"; how="新規生成"; } ;;
    VAPID_PRIVATE_KEY)  [ -z "$NEW_VAPID_PRIVATE" ] || { val="$NEW_VAPID_PRIVATE"; how="新規生成"; } ;;
  esac
  if [ -z "$val" ]; then
    case "$key" in
      SESSION_SECRET) val="$(openssl rand -hex 32)" how="新規生成" ;;
      SERVER_ADMIN_PASSWORD)
        val="$(openssl rand -hex 16)" how="新規生成（値はデプロイ後、サーバーの ~/containers/space/space-env.yml で確認できます）" ;;
      *)
        # 生成できない値（X のトークン）。端末から実行していれば入力を求め、そうでなければ後回しにする。
        if [ -t 0 ]; then
          printf '  %s の値を入力してください（表示されません。空 Enter で後回し）: ' "$key"
          read -rs val; echo
        fi
        if [ -z "$val" ]; then
          MISSING_SECRETS+=("$key")
          echo "  $key: 未登録（後で登録してください）"
          continue
        fi
        how="入力値" ;;
    esac
  fi
  printf '%s' "$val" | gh secret set "$key" --env production --repo "$REPO"
  echo "  $key: $how"
done
unset val current

# --- 6. push ---
say "main を push"
git push -u origin main

TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
if [ "${#MISSING_SECRETS[@]}" -gt 0 ]; then
  say "未登録のシークレットがあります（登録するまでデプロイは配置前に中断します）"
  for key in "${MISSING_SECRETS[@]}"; do
    echo "  gh secret set $key --env production --repo $REPO"
  done
  [ -z "$TAG" ] || echo "登録後にデプロイ: git push origin $TAG"
elif [ -n "$TAG" ]; then
  if [ "$RELEASE" -eq 0 ]; then
    printf '\n%s を push して本番へデプロイしますか？（Pod 再起動で進行中のスペースは切断されます） [y/N] ' "$TAG"
    read -r ans || ans=""
    case "$ans" in y|Y) RELEASE=1 ;; esac
  fi
  if [ "$RELEASE" -eq 1 ]; then
    git push origin "$TAG"
    say "デプロイを開始しました。進行状況: gh run watch --repo $REPO"
  else
    say "準備完了。デプロイするときは: git push origin $TAG"
  fi
fi
