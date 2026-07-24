# 手動スモークテスト手順（Space）

> リファクタリングの各フェーズ後に、既存挙動が壊れていないことを人手で確認するためのチェックリスト。
> 自動テストは純粋関数のみ（`npm test`）をカバーするため、ルート/DB/LiveKit/OpenSearch を含む
> 経路はここで確認する。実行環境は devcontainer（`.devcontainer/docker-compose.yml`：
> app=5173 / postgres / livekit / opensearch=9200）を前提とする。
>
> 記法: 各項目の「Phase」列は、少なくともそのフェーズ完了後に確認すべきことを示す。

## 前提
- `npm run dev` が起動し `http://localhost:5173`（または表示ポート）へアクセスできる
- OpenSearch が `http://opensearch:9200` で到達可能（`curl` で確認）
- X OAuth はテスト用クライアントが `.env` に設定済み（無い場合、認証系項目はスキップし理由を報告）

## チェックリスト

| # | シナリオ | 手順 | 期待結果 | Phase |
|---|---|---|---|---|
| S1 | ランディング | 未ログインで `/` を開く | 「𝕏でサインイン」導線が出る | 2 |
| S2 | ログイン | X 認証を通す | 既存ホストは `/spaces`、新規×一覧流入は `/auth/verify-admin` へ（OAuth 3分岐） | 3 |
| S3 | 一覧表示 | `/spaces` を開く | 開催中スペースのみが新しい順に並ぶ（終了済みは出ない） | 2 |
| S4 | スペース作成 | 名前を入れて作成 | 作成され `/spaces/:id` へ。公開なら通知フォロワーへ Push（フォロワーがいれば） | 3 |
| S5 | 入室（ホスト） | 自分のスペースに入る | 音声UI・参加者一覧に自分（👑）が出る | 5 |
| S6 | 入室（ゲスト/フォロー限定） | 別アカウントで入る | フォロー済みは自動入室、非フォローは承認制画面 | 3 |
| S7 | 承認フロー | ゲストが申請→ホストが承認 | ゲストが入室でき、拒否/退出も機能する | 5 |
| S8 | 催促 | 申請者が10秒後に催促 | ホストに NudgeModal ＋通知音（3回） | 5 |
| S9 | チャット | テキスト送信・画像貼り付け・削除 | 全員に届き、削除は「削除されました」表示 | 5 |
| S10 | リアクション | 絵文字・名指しリアクション | 全体表示3秒／名指しは相手にトースト | 5 |
| S11 | 入退室記録 | 別タブで入退室、リロード | 入室/退室が記録される。リロード/瞬断は記録に出ない（8秒デバウンス） | 2 |
| S12 | スペース終了 | ホストが「閉じる」 | ステータス画面（配信時間・合計人数・JST終了時刻）。参加者は一覧へ | 5 |
| S13 | admin ログイン | `/admin` にパスワードで入る | トークン発行・削除・スペース強制終了ができる | 3 |
| S14 | 監査ログ閲覧 | `/admin/logs` を開く | IP・アカウント・種別で検索でき、OpenSearch 接続バッジが緑 | 4 |
| S15 | アカウント削除 | `/account` で username 一致削除 | セッション破棄され、関連データが消える | — |

## 監査ログの回帰確認（Phase 3/4 で必須）
S2・S4 を実施したあと、OpenSearch にログが出続けていることを確認する:

```bash
# operation ログ（actor.username 付き）
curl -s "http://opensearch:9200/space-logs-operation-*/_search?size=5&sort=@timestamp:desc" \
  | python3 -c "import sys,json;[print(h['_source'].get('action'), h['_source'].get('actor',{}).get('username')) for h in json.load(sys.stdin)['hits']['hits']]"

# access ログ（本番 server.js または dev devAccessLog 経由）
curl -s "http://opensearch:9200/space-logs-access-*/_count"
```
期待: `space.create` 等の operation が actor.username 付きで記録され、access ログ件数が増える。

## Docker ビルド確認（Phase 4 で必須）
```bash
docker build -t space:refactor-test .
# ビルド後、server.js が起動し listening まで到達するか（ローカルで DB/OpenSearch を繋いで）:
#   npm run build && node server.js  →  [server] listening on http://0.0.0.0:3000 (production)
```
特に「`server.js` がバンドル外で import する実行時ファイルがイメージに含まれているか」を確認する
（過去に `access-log.server.js` の COPY 漏れで本番クラッシュループが発生した）。
