# ログ方針（logging policy）

本アプリのログは、監査グレードの OpenSearch 集約基盤（`app/utils/log.server.ts` の
`logSystem` / `logOperation` / `logRoomEvent` と、最エッジのアクセスログ）を正とする。
`console.*` と OpenSearch 送信が二重／片肺になっていた状態を統一するための規約。

## 原則

1. **サーバー側の異常（ops が気付くべき error/warn）は `logSystem` を正とする。**
   `logSystem` は OpenSearch（`system` インデックス）へ fire-and-forget で送る。
   同じ事象に対して `console.error` を**併記しない**（二重出力・ノイズになる）。

2. **ユーザー/管理者の操作は `logOperation`、入退室など room イベントは `logRoomEvent`。**
   これらは `operation` インデックスへ actor 付きで記録する。

3. **アクセスログ（全 HTTP）は最エッジで自動記録**（本番 `server.js` / 開発 `vite.config.ts` の
   `devAccessLog`）。個別ルートで access ログを手書きしない。

4. **`console.log` によるデバッグ出力はコミットしない**（特に PII を含むもの。Phase 2 で除去済み）。

5. **例外的に `console` が許容される場面**:
   - ログ基盤自体が使えない最初期のブートストラップ
   - Service Worker（`public/sw.js`）などブラウザ側でサーバーログ基盤が無い箇所
   - `logSystem` を呼べない純粋 util からの、開発補助目的の最小限の警告
   これら以外で「異常を console だけに出す」ことは避ける（OpenSearch に残らないため）。

## 現状と適用状況

| 箇所 | 以前 | 対応 |
|------|------|------|
| `registration.server.ts` ユーザー作成失敗 | `console.error` のみ（OpenSearch に残らない） | `logSystem`（`user.create.failed`）へ変更 ✅ |
| `push.server.ts` 送信失敗 | `console.error` ＋ `logSystem` の二重 | `console.error` を除去し `logSystem` に一本化 ✅ |
| `entry.server.tsx` `handleError` | `logSystem` ＋ `console.error` の二重（97-98） | **未対応（要フォロー）**。未捕捉エラー経路のため慎重に扱う。原則1に従い将来 console 併記を除去する |
| `entry.server.tsx` `onError`（ストリーミング中） | `console.error` のみ | **未対応**。クライアント切断など良性のノイズを含むため、logSystem 化はレベル設計を検討してから |
| `spaces.$id.tsx` / `spaces.tsx` の `console.error`（外部連携失敗の握りつぶし） | `console.error` | 段階的に `logSystem` へ寄せる（Phase 4 フォロー） |

> 未対応の項目は、観測性を落とさないよう「レベル（error/warn/info）」と「良性ノイズの扱い」を
> 決めてから移行する。本ドキュメントを更新しながら順次適用すること。
