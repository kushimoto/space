// app/utils/routing.ts
//
// ルーティング関連の共有ユーティリティ（クライアント/サーバー両方から使える plain モジュール。
// ※ .server ではないため、コンポーネントからも import 可）。

// 個別スペースへの遷移かどうかの判定。OAuth 後のゲスト直通判定（サーバー）と、
// verify-admin の表示分岐（クライアント）の双方で使うため、ここに集約する。
export const SPACE_PATH_RE = /^\/spaces\/.+/;

// 戻り先として保持する文字列の上限（Cookie セッションに載るので長すぎるものは受けない）。
const MAX_REDIRECT_TO_LENGTH = 512;

// 制御文字（ヘッダ分割などの温床）。
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * React Router の単一フェッチ（single fetch）の内部 URL を、人がブラウザで開ける URL に直す。
 *
 * ⚠️ これが必要な理由（「一覧に戻ると表示が壊れる」事故の再発防止）
 *   クライアント側遷移では、ローダーは `/spaces` ではなく **`/spaces.data?_routes=...`** という
 *   内部 URL で呼ばれる（末尾が `/` のパスは `/_.data`）。`request.url` もその形なので、
 *   そこから認証後の戻り先を組み立てると `/auth/twitter?redirectTo=%2Fspaces.data` になり、
 *   X 認証から帰ってきたときに `/spaces.data` へ document 遷移してしまう。この URL はサーバーが
 *   turbo-stream のデータを返すので、ブラウザには生のデータが出る（＝一覧の表示が崩れる）。
 *   → 戻り先に使う前に必ずここを通し、`.data` と単一フェッチ用パラメータを落とす。
 */
export function toBrowserPath(pathAndSearch: string): string {
  const q = pathAndSearch.indexOf("?");
  let pathname = q === -1 ? pathAndSearch : pathAndSearch.slice(0, q);
  const rawSearch = q === -1 ? "" : pathAndSearch.slice(q + 1);

  // "/spaces/_.data" は元が "/spaces/"（末尾スラッシュ）なので、スラッシュだけ残す。
  if (pathname.endsWith("/_.data")) pathname = pathname.slice(0, -"_.data".length);
  else if (pathname.endsWith(".data")) pathname = pathname.slice(0, -".data".length);

  const params = new URLSearchParams(rawSearch);
  params.delete("_routes"); // 単一フェッチが付ける内部パラメータ
  const search = params.toString();
  return `${pathname || "/"}${search ? `?${search}` : ""}`;
}

/**
 * 認証後の戻り先として使ってよい値かを検査し、整えた結果を返す（危なければ fallback）。
 * 許すのは自サイト内の絶対パスだけ。`//evil.com` や `/\evil.com` はブラウザが外部URLとして
 * 扱うためオープンリダイレクトになる（`redirectTo` はクエリで誰でも渡せる）。
 * 認証系のパスも弾く（そこへ戻すと認証フローがループする）。
 * セッションから読むときにも通すこと：`.data` を掴んだままの古い Cookie もここで直る。
 */
export function safeRedirectTo(value: unknown, fallback = "/spaces"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_TO_LENGTH) return fallback;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return fallback;
  if (CONTROL_CHARS_RE.test(trimmed)) return fallback;
  const path = toBrowserPath(trimmed);
  if (path.startsWith("/auth/")) return fallback;
  return path;
}

/** ローダー/アクションの request から、認証後に戻ってくるべきパスを作る。 */
export function redirectPathFromRequest(request: Request, fallback = "/spaces"): string {
  const url = new URL(request.url);
  return safeRedirectTo(`${url.pathname}${url.search}`, fallback);
}
