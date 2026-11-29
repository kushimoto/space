// app/routes/emoji.request.tsx
//
// カスタム絵文字の登録申請を受け付けるエンドポイント（一般ユーザー用・UIなし）。
// スペース画面の絵文字ピッカー内のフォームから multipart POST される。
// ショートコードの最終決定は管理者（/admin/emoji）。ここで受けるのは画像と「希望」だけ。
// ※ /emoji/:name（画像配信）と同じ階層だが、静的セグメントが優先されるため衝突しない
//   （その代わり絵文字名 "request" は emoji.server.ts で予約語として弾く）。

import { data, redirect } from "react-router";
import { getSessionFromRequest } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { getSuspensionByXId } from "~/utils/account.server";
import { logOperation } from "~/utils/log.server";
import { MAX_EMOJI_BYTES, isValidEmojiName, sniffImageMime } from "~/utils/emoji";

// 未処理の申請をユーザーあたり何件まで持てるか（絵文字爆撃の抑止）。
const MAX_PENDING_PER_USER = 5;

// GET で直接開かれた場合の逃がし先（このルートに画面はない）。
export async function loader() {
  return redirect("/spaces");
}

export async function action({ request }: { request: Request }) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");
  if (!xUser?.xId) return data({ error: "ログインが必要です" }, { status: 401 });

  // 凍結アカウントは申請できない（チャット等と同じ扱い）。
  const suspension = await getSuspensionByXId(xUser.xId);
  if (suspension?.suspendedAt) return data({ error: "この操作は行えません" }, { status: 403 });

  const formData = await request.formData();
  const file = formData.get("file");
  const suggestedRaw = String(formData.get("suggestedName") || "").trim().toLowerCase();

  if (!(file instanceof File) || file.size === 0) {
    return data({ error: "画像ファイルを選択してください" }, { status: 400 });
  }
  if (file.size > MAX_EMOJI_BYTES) {
    return data({ error: `画像が大きすぎます（上限 ${MAX_EMOJI_BYTES / 1024}KB）` }, { status: 400 });
  }
  // 希望ショートコードは任意。入れるなら形式チェックだけする（重複は承認時に管理者が解決）。
  if (suggestedRaw && !isValidEmojiName(suggestedRaw)) {
    return data({ error: "希望ショートコードは英小文字・数字・_・- の1〜32文字で入力してください" }, { status: 400 });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return data({ error: "対応していない画像形式です（GIF / PNG / WebP / JPEG のみ）" }, { status: 400 });
  }

  const pending = await db.customEmojiRequest.count({ where: { requesterXId: xUser.xId } });
  if (pending >= MAX_PENDING_PER_USER) {
    return data({ error: `審査待ちの申請が多すぎます（最大${MAX_PENDING_PER_USER}件）。承認・却下をお待ちください。` }, { status: 429 });
  }

  await db.customEmojiRequest.create({
    data: {
      suggestedName: suggestedRaw || null,
      mime,
      data: bytes,
      requesterXId: xUser.xId,
      requesterName: xUser.name ?? null,
    },
  });
  await logOperation({
    request,
    action: "emoji.request.submit",
    outcome: "success",
    detail: { suggestedName: suggestedRaw || null, mime, size: file.size },
  });
  return data({ ok: true });
}
