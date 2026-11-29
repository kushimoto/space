// app/utils/emoji.ts
//
// カスタム絵文字の共有バリデーション。
// 管理画面での直接追加（admin.emoji.tsx）と、一般ユーザーの登録申請（emoji.request.tsx）で共用する。
// ※ 意図的に .server を付けていない：秘匿情報がなく、UI 側も定数（上限サイズ等）を表示に使うため。

// アップロード上限。絵文字は小さく表示されるので、GIF アニメ込みでもこれで足りる。
export const MAX_EMOJI_BYTES = 256 * 1024;

export const EMOJI_NAME_RE = /^[a-z0-9_-]{1,32}$/;

// ルーティングと衝突する名前は使えない（/emoji/request は申請エンドポイント）。
const RESERVED_EMOJI_NAMES = new Set(["request"]);

export function isValidEmojiName(name: string): boolean {
  return EMOJI_NAME_RE.test(name) && !RESERVED_EMOJI_NAMES.has(name);
}

// 先頭バイトで画像形式を判定する（Content-Type の自己申告は信用しない）。
// 対応外の形式（SVG など）は null を返して拒否する。
export function sniffImageMime(bytes: Uint8Array): string | null {
  const ascii = (start: number, len: number) => String.fromCharCode(...bytes.slice(start, start + len));
  if (bytes.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 3) === "PNG") return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  return null;
}
