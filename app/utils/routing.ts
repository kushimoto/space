// app/utils/routing.ts
//
// ルーティング関連の共有ユーティリティ（クライアント/サーバー両方から使える plain モジュール。
// ※ .server ではないため、コンポーネントからも import 可）。

// 個別スペースへの遷移かどうかの判定。OAuth 後のゲスト直通判定（サーバー）と、
// verify-admin の表示分岐（クライアント）の双方で使うため、ここに集約する。
export const SPACE_PATH_RE = /^\/spaces\/.+/;
