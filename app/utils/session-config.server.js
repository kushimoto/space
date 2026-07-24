// app/utils/session-config.server.js
//
// セッション Cookie 設定の「単一の真実」。
//   - app/utils/session.server.ts（アプリ本体のセッション）
//   - app/utils/access-log.server.js（アクセスログの actor 復元用デコーダ）
// の双方がこれを import する。両者の設定が食い違うと Cookie 署名検証が壊れ、
// アクセスログの actor 復元が静かに失敗するため、必ずここ1箇所で定義する。
//
// plain JS（server.js 経由で実行時に読まれる access-log.server.js が import するため）。
// 型は session-config.server.d.ts を参照。

const MODE = process.env.NODE_ENV || "development";
const SECRET = process.env.SESSION_SECRET;

// 本番で SESSION_SECRET 未設定なら起動時に fail-fast（弱鍵での運用を防ぐ）。
// 開発は従来どおりフォールバックで手軽に動かせる。
if (MODE === "production" && !SECRET) {
  throw new Error(
    "SESSION_SECRET is not set. It is required in production (Cookie 署名鍵). 環境変数を設定してください。"
  );
}

export const SESSION_COOKIE = {
  name: "__x_space_session",
  sameSite: "lax",
  path: "/",
  httpOnly: true,
  // 開発のみ: 未設定時はハードコードの弱鍵にフォールバック（本番は上で起動エラーにしている）。
  secrets: [SECRET || "super-secret-key-1234"],
  secure: MODE === "production",
};
