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
| 実行 | Node 22 / Docker（独自 Express サーバー `server.js`、起動時 `prisma migrate deploy`） |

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

## 主要ディレクトリ

```
app/routes/        # 画面・API（React Router のファイルベース、routes.ts で明示）
app/utils/         # サーバーユーティリティ（*.server は サーバー専用）
app/components/    # 共有 UI
prisma/            # schema・migrations
server.js          # 本番 Express（最エッジのアクセスログ）
docs/              # 運用・テスト手順
```
