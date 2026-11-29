// app/routes/emoji.$name.tsx
//
// カスタム絵文字の画像を配信するリソースルート。認証は掛けない：
// 絵文字は機微情報ではなく、チャット参加者全員（OGPカードのプレビュー等も含む）が読む。
// クライアントは URL に ?v=updatedAt を付けてくる前提で immutable キャッシュにする
// （同名で登録し直すと v が変わり、自然に新画像へ切り替わる）。

import { data } from "react-router";
import { db } from "~/utils/db.server";
import type { Route } from "./+types/emoji.$name";

export async function loader({ params }: Route.LoaderArgs) {
  const name = params.name ?? "";
  // 名前の形式に合わないものは DB を引くまでもなく 404。
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw data("not found", { status: 404 });
  const emoji = await db.customEmoji.findUnique({ where: { name } });
  if (!emoji) throw data("not found", { status: 404 });
  return new Response(new Uint8Array(emoji.data), {
    headers: {
      "Content-Type": emoji.mime,
      "Cache-Control": "public, max-age=31536000, immutable",
      // 万一 SVG 等が紛れ込んでもスクリプト実行させない保険。
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}
