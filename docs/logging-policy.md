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
| `entry.server.tsx` `handleError` | `logSystem` ＋ `console.error` の二重（97-98） | `console.error` を除去し `logSystem` に一本化 ✅ |
| `entry.server.tsx` `onError`（ストリーミング中） | `console.error` のみ | **未対応**。クライアント切断など良性のノイズを含むため、logSystem 化はレベル設計を検討してから |
| `spaces.$id.tsx` / `spaces.tsx` の `console.error`（外部連携失敗の握りつぶし） | `console.error` | 段階的に `logSystem` へ寄せる（Phase 4 フォロー） |

> 未対応の項目は、観測性を落とさないよう「レベル（error/warn/info）」と「良性ノイズの扱い」を
> 決めてから移行する。本ドキュメントを更新しながら順次適用すること。

## 保存期間（retention）

ログは**一定期間だけ保持し、自動削除する**。実装は `app/utils/log-retention.server.js`（純粋ロジック
＋ index 操作）と `app/utils/log-retention-sweeper.server.ts`（DB・スケジューラ）、管理画面は
`/admin/retention`。

### 既定の保存期間

| 対象 | 既定 | 環境変数 | 根拠 |
|------|------|----------|------|
| access（全HTTPリクエスト＝通信履歴） | 90日 | `LOG_RETENTION_DAYS_ACCESS` | 発信者情報開示請求に応じられる実務上の下限。通信の秘密に触れる情報量が最も多いので下限を満たす最短に置く |
| operation（ユーザー/管理者の操作） | 180日 | `LOG_RETENTION_DAYS_OPERATION` | 不正利用の調査・紛争対応に必要な期間 |
| system（内部イベント・例外） | 30日 | `LOG_RETENTION_DAYS_SYSTEM` | 障害調査が目的。個人データの含有は限定的 |
| 入退室記録（DB `SpacePresenceEvent`） | 180日 | `LOG_RETENTION_DAYS_PRESENCE` | operation ログと同内容なので同値。片方だけ消しても意味がない |
| 一覧の訪問記録（DB `SpaceListVisit`） | access と同じ | （access の設定に従う） | 訪問者カウンター用（xId × JSTの暦日）。実質アクセス記録なので access と揃える |

設定範囲は 7〜1825日（上限5年 = 民法166条1項の債権の消滅時効に合わせた運用上の天井）。
範囲外・数値でない値は丸めるかフォールバックし、理由を `system` ログと `/admin/retention` に出す
（黙って無期限保存／即削除になるのを防ぐ）。

### 日本法上の位置づけ

- **消す義務**: 電気通信事業法4条（通信の秘密）と総務省「電気通信事業における個人情報等の適正な
  取扱いに関するガイドライン」は、通信履歴を「業務の遂行上必要な範囲で、**保存期間を定めて**」
  記録することを求める。個人情報保護法22条は、必要がなくなった個人データの遅滞ない消去を求める。
  → 無期限保存はしない。
- **残す必要**: 情報流通プラットフォーム対処法（旧プロバイダ責任制限法）に基づく発信者情報開示請求や、
  警察・裁判所からの照会に応じるには接続元IPを含む記録が残っている必要がある（実務上3ヶ月以上）。
  → `ADVISED_MIN_DAYS` を下回る設定には警告を出す（強制はしない）。
- **消してはいけない場合**: 刑事訴訟法197条3項の通信履歴の保全要請（30日以内・延長で最長60日）を
  受けた記録は、保存期間を過ぎても消去できない。
  → **保全ホールド**（`LogPreservationHold`）に登録すると、対象期間の index と入退室記録は
    スイープの対象外になる。`expiresAt` は必須（無期限ホールド＝実質的な無期限保存を作らせない）。

### 削除の単位と境界

削除は**日次 index 単位**（`${base}-${type}-YYYY.MM.DD`、UTC日付）。index 内の最新ドキュメントは
その日の 23:59:59 UTC なので、`日付 + 保存日数 + 1日` 以降になるまで削除しない。保存期間内のログを
1件でも巻き込まないための安全側の丸めで、境界では最大1日ぶん長く残る。

命名規則に完全一致しない index は**絶対に削除しない**（`isDeletableLogIndexName`）。
ワイルドカード・カンマ区切り・他システムの index を誤って消さないための最後の砦。

### 実行タイミングと証跡

- サーバー起動の1分後に1回（キャッチアップ）＋以後毎日 JST 4時（`LOG_RETENTION_SWEEP_HOUR_JST`）。
  起動フックは `app/entry.server.tsx` の `startRetentionScheduler()`。
- 削除の証跡は `LogRetentionSweep`（DB）に残す。`system` ログにだけ書くと**その記録自体が
  保存期間で消えて**ポリシー遵守を立証できなくなるため。何も削除しなかった定期実行は記録しない。
- `OPENSEARCH_URL` 未設定の環境ではスケジューラを起動しない（ログ出力自体が no-op のため）。
