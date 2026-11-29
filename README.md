# Space — X連携型 音声スペースアプリ

X（旧Twitter）アカウント連携を前提とした、リアルタイム音声配信・チャットの「スペース」アプリ。
LiveKit を用いて自前サーバー上で音声ルームを提供する（Twitter Spaces / Clubhouse 類似）。

- **ホスト**（`/admin` で発行する登録トークンで登録）がスペースを作成・運営する
- **ゲスト**は X 認証でスペースに参加し、音声・チャット・リアクションで交流する
- 入室制御: フォロー限定 / 承認制 / 一覧公開 ON・OFF / 申請受付 ON・OFF
- PWA インストール可能。Web Push で「フォロー中ホストの公開スペース開始」を通知
- 全アクセス・全操作・入退室を OpenSearch へ監査ログ集約（接続元IP・アカウント横断照合）

> 詳細な仕様は [`requirements.md`](./requirements.md)（実装から逆算した要件定義書）を参照。

## 技術スタック

| 分類 | 採用 |
|------|------|
| フレームワーク | React Router v8（SSR） / React 19 / TypeScript 5.9 |
| スタイル / ビルド | Tailwind CSS v4 / Vite 8 |
| 音声・データ | LiveKit（client / components-react / server-sdk） |
| DB / ORM | PostgreSQL 17 / Prisma 7（`@prisma/adapter-pg`） |
| 認証 | X OAuth 2.0（PKCE, S256）＋ Cookie セッション |
| 通知 | Web Push（VAPID）＋ Service Worker（PWA） |
| ログ基盤 | OpenSearch 2.18（system / operation / access の3ジャンル） |
| 実行 | Node 22 / コンテナ（本番は rootless Podman + Quadlet。独自 Express サーバー `server.js`、起動時 `prisma migrate deploy`） |

## セットアップ（開発）

開発は devcontainer 前提（`.devcontainer/`）。app / postgres / livekit / opensearch が
`spacenet` で連携する。`.env` は `.env.example` を元に用意する。

```bash
npm install
npm run dev        # http://localhost:5173（--host 0.0.0.0）
```

## 検証コマンド

```bash
npm run typecheck  # react-router typegen && tsc
npm test           # vitest（純粋関数の unit テスト）
npm run build      # 本番ビルド
```

ルート/DB/LiveKit/OpenSearch を含む経路の手動確認は [`docs/smoke-test.md`](./docs/smoke-test.md) を参照。

## 本番

```bash
npm run build
npm run start      # node ./server.js（最エッジでアクセスログを記録する独自 Express）
```

Docker（`Dockerfile`）: Node 22 マルチステージ。`docker-entrypoint.sh` が起動時に
`prisma migrate deploy`（リトライ付き）を実行してから `node server.js` を起動する。

> ⚠️ `server.js` はビルドバンドルの外で動き、`app/utils/*.server.js`（`opensearch.server.js` /
> `access-log.server.js`）を実行時に直接 import する。これらは Dockerfile で個別に本番イメージへ
> COPY する必要がある（コピー漏れは起動時 `ERR_MODULE_NOT_FOUND` の原因になる）。

## リリースとデプロイ

バージョンは `package.json` の `version`（SemVer）と Git タグ `vX.Y.Z` で管理する。
`main` への push / PR では CI（typecheck・test・build）だけが走り、**`v*` タグを push した時だけ**
本番へデプロイされる（`.github/workflows/release.yml`）。

```bash
npm version patch            # 0.1.0 → 0.1.1（minor / major も同様）。コミットとタグ v0.1.1 を作る
git push --follow-tags       # タグの push がデプロイの引き金
```

タグ push 後の流れ: CI → イメージを `ghcr.io/<owner>/<repo>:<version>` へ push → Ansible
（`ansible/deploy.yml`）で本番へデプロイ（pull → `space-pod.yml` / `space.kube` を配置 →
`systemctl --user restart space.service` → 起動確認）→ GitHub Release 作成。
ロールバックは、戻したいタグの Release ワークフロー実行を Actions 画面から Re-run する。

> ⚠️ Pod 全体（DB・LiveKit・OpenSearch 含む）を再起動するため、デプロイ時は進行中のスペースが切断される。

### 本番サーバーの構成（rootless Podman + Quadlet。Docker は使わない）

イメージは amd64 / arm64 の両対応（マルチアーキテクチャ）で push されるので、x86 サーバーでも Arm サーバーでも
同じ手順で動く。Pod 内の PostgreSQL・LiveKit・OpenSearch の公式イメージも arm64 に対応している。

| ファイル（サーバー） | 元 | 管理 |
|------|------|------|
| `~/containers/space/space-pod.yml` | `ansible/templates/space-pod.yml.j2` | Git（デプロイのたびに Ansible が配置） |
| `~/.config/containers/systemd/space.kube` | `ansible/templates/space.kube.j2` | Git（同上） |
| `~/containers/space/space-env.yml` | `ansible/setup.yml` が生成 | **Git 管理外**。シークレットを含む環境変数 |

サーバー上のファイルは手で編集しない（次のデプロイで上書きされる）。配置先は `ansible/group_vars/all.yml`。

初回セットアップは手元の PC から 1 コマンドで行う（`gh auth login` 済み・`ansible` 導入済みで、サーバーへ ssh で入れること）:

```bash
scripts/bootstrap-deploy.sh <ssh接続先>      # 例: kusshie@space.example.com や ~/.ssh/config の Host 名
```

これが行うこと（再実行して安全）:

1. GitHub リポジトリを作成して `origin` に設定（既にあればそれを使う）
2. デプロイ専用の SSH 鍵を生成
3. `ansible/setup.yml` でサーバーをセットアップ: `space-env.yml` を生成（稼働中のコンテナがあれば現在の値を
   引き継ぎ、LiveKit のシークレットだけ新規生成。無い値は生成）、linger 有効化、デプロイ鍵の登録
4. GitHub の Environment `production` に Secrets（`DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_PORT` /
   `DEPLOY_SSH_KEY` / `DEPLOY_KNOWN_HOSTS`）を登録
5. `main` を push し、確認のうえ最新タグを push（＝初回デプロイ）

ssh 設定の接続先が GitHub から届かない場合（LAN 内 IP・ProxyJump）は `--public-host` / `--public-port` で
公開側の接続先を指定する。

手元から直接デプロイすることもできる（CI を通さない緊急時など）:

```bash
ansible-playbook -i "<ssh接続先>," ansible/deploy.yml -e space_image=ghcr.io/<owner>/<repo>:<version>
```

値を後から変えるときはサーバーの `space-env.yml` を直接編集して
`systemctl --user restart space.service`。

## 主要ディレクトリ

```
app/routes/        # 画面・API（React Router のファイルベース、routes.ts で明示）
app/utils/         # サーバーユーティリティ（*.server は サーバー専用）
app/components/    # 共有 UI
prisma/            # schema・migrations
server.js          # 本番 Express（最エッジのアクセスログ）
docs/              # 運用・テスト手順
ansible/           # 本番デプロイ（deploy.yml）と初期セットアップ（setup.yml）
```
