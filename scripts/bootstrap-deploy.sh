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
#
#   やること（どれも再実行して安全）:
#     1. GitHub リポジトリを作成し origin に設定（既に origin があればそれを使う）
#     2. デプロイ専用の SSH 鍵を生成し、公開鍵をサーバーの authorized_keys に登録
#     3. サーバーで scripts/setup-server.sh を実行（space-env.yml の生成・linger 有効化）
#     4. GitHub の Environment "production" に DEPLOY_* の Secrets を登録
#     5. main を push。確認のうえ最新タグを push（＝デプロイ開始）
#
#   必要なもの: gh（`gh auth login` 済み）、サーバーへ ssh で入れること。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

TARGET="" PUBLIC_HOST="" PUBLIC_PORT="" REPO="" VISIBILITY="--public" RELEASE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --public-host) PUBLIC_HOST="$2"; shift 2 ;;
    --public-port) PUBLIC_PORT="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --private) VISIBILITY="--private"; shift ;;
    --release) RELEASE=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    -*) echo "不明なオプション: $1" >&2; exit 2 ;;
    *) TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || { sed -n '2,20p' "$0"; exit 2; }

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { echo "エラー: $*" >&2; exit 1; }

command -v gh >/dev/null || die "gh CLI が必要です: https://cli.github.com/ （インストール後 gh auth login）"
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
ssh "$TARGET" 'podman --version' \
  || die "ssh $TARGET で接続できない、または podman がありません。"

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
say "デプロイ専用 SSH 鍵を生成してサーバーに登録"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
COMMENT="space-deploy@github-actions"
ssh-keygen -q -t ed25519 -N "" -C "$COMMENT" -f "$WORK/id_deploy"
# 同じコメントの古い鍵を消してから追加する（再実行で鍵が増えないように）。
ssh "$TARGET" "umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; \
  grep -v ' $COMMENT\$' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.tmp || true; \
  cat >> ~/.ssh/authorized_keys.tmp; mv ~/.ssh/authorized_keys.tmp ~/.ssh/authorized_keys" < "$WORK/id_deploy.pub"

# --- 3. サーバー側セットアップ ---
say "サーバーで space-env.yml を生成"
ssh "$TARGET" 'mkdir -p ~/containers/space'
scp -q scripts/setup-server.sh "$TARGET:containers/space/setup-server.sh"
ssh "$TARGET" 'bash ~/containers/space/setup-server.sh'

# --- 4. GitHub 側の Secrets ---
say "GitHub から見た接続先 $SSH_USER@$HOST:$PORT を確認"
ssh-keyscan -T 10 -p "$PORT" "$HOST" > "$WORK/known_hosts" 2>/dev/null
[ -s "$WORK/known_hosts" ] || die "ssh-keyscan が $HOST:$PORT に届きません。--public-host / --public-port を確認してください。"
# 生成した鍵で、公開側の経路から実際に入れることを確かめる。
ssh -i "$WORK/id_deploy" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o UserKnownHostsFile="$WORK/known_hosts" -o StrictHostKeyChecking=yes -F /dev/null \
    -p "$PORT" "$SSH_USER@$HOST" 'test -f ~/containers/space/space-env.yml' \
  || die "デプロイ鍵で $SSH_USER@$HOST:$PORT に接続できませんでした。"

say "Environment 'production' に Secrets を登録 ($REPO)"
gh api -X PUT "repos/$REPO/environments/production" >/dev/null
gh secret set DEPLOY_HOST --env production --repo "$REPO" --body "$HOST"
gh secret set DEPLOY_USER --env production --repo "$REPO" --body "$SSH_USER"
gh secret set DEPLOY_PORT --env production --repo "$REPO" --body "$PORT"
gh secret set DEPLOY_SSH_KEY --env production --repo "$REPO" < "$WORK/id_deploy"
gh secret set DEPLOY_KNOWN_HOSTS --env production --repo "$REPO" < "$WORK/known_hosts"

# --- 5. push ---
say "main を push"
git push -u origin main

TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
if [ -n "$TAG" ]; then
  if [ "$RELEASE" -eq 0 ]; then
    printf '\n%s を push して本番へデプロイしますか？（Pod 再起動で進行中のスペースは切断されます） [y/N] ' "$TAG"
    read -r ans
    case "$ans" in y|Y) RELEASE=1 ;; esac
  fi
  if [ "$RELEASE" -eq 1 ]; then
    git push origin "$TAG"
    say "デプロイを開始しました。進行状況: gh run watch --repo $REPO"
  else
    say "準備完了。デプロイするときは: git push origin $TAG"
  fi
fi
