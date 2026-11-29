// app/routes/admin.emoji.tsx
//
// 管理者用カスタム絵文字管理画面（Slack のカスタム絵文字に相当）。
// GIF/PNG/WebP/JPEG をアップロードして :name: のショートコードを登録すると、
// チャット欄で画像に展開される（描画側は components/space/live.tsx の ChatBox）。
// 画像は CustomEmoji テーブルに直接保存し、/emoji/:name で配信する。

import * as React from "react";
import { redirect, data, useLoaderData, useActionData, Form, Link, useNavigation } from "react-router";
import {
  FaceSmileIcon,
  ArrowLeftIcon,
  ArrowUpTrayIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { getSessionFromRequest } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { logOperation } from "~/utils/log.server";
import { MAX_EMOJI_BYTES, isValidEmojiName, sniffImageMime } from "~/utils/emoji";
import type { Route } from "./+types/admin.emoji";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");

  // data(Bytes) は一覧に不要なので select で外す（絵文字が増えても一覧が重くならないように）。
  const emojis = await db.customEmoji.findMany({
    select: { id: true, name: true, mime: true, createdAt: true, updatedAt: true },
    orderBy: { name: "asc" },
  });
  // 一般ユーザーからの登録申請。まだ CustomEmoji ではないので /emoji/:name で配信できず、
  // プレビューは data URL でインライン返しする（管理者だけが見る少件数リストなので許容）。
  const requests = await db.customEmojiRequest.findMany({
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  return {
    emojis: emojis.map((e) => ({
      id: e.id,
      name: e.name,
      mime: e.mime,
      createdAt: e.createdAt.toISOString(),
      src: `/emoji/${e.name}?v=${e.updatedAt.getTime()}`,
    })),
    requests: requests.map((r) => ({
      id: r.id,
      suggestedName: r.suggestedName,
      mime: r.mime,
      requesterName: r.requesterName,
      requesterXId: r.requesterXId,
      createdAt: r.createdAt.toISOString(),
      dataUrl: `data:${r.mime};base64,${Buffer.from(r.data).toString("base64")}`,
    })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");

  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "add") {
    const name = String(formData.get("name") || "").trim().toLowerCase();
    const file = formData.get("file");

    if (!isValidEmojiName(name)) {
      return data({ error: "名前は英小文字・数字・_・- の1〜32文字で入力してください（例: thinking_face。\"request\" は予約語）" }, { status: 400 });
    }
    if (!(file instanceof File) || file.size === 0) {
      return data({ error: "画像ファイルを選択してください" }, { status: 400 });
    }
    if (file.size > MAX_EMOJI_BYTES) {
      return data({ error: `画像が大きすぎます（上限 ${MAX_EMOJI_BYTES / 1024}KB）。絵文字サイズに縮小してください。` }, { status: 400 });
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mime = sniffImageMime(bytes);
    if (!mime) {
      return data({ error: "対応していない画像形式です（GIF / PNG / WebP / JPEG のみ）" }, { status: 400 });
    }
    const dup = await db.customEmoji.findUnique({ where: { name }, select: { id: true } });
    if (dup) {
      return data({ error: `:${name}: は既に登録されています。置き換える場合は先に削除してください。` }, { status: 400 });
    }

    await db.customEmoji.create({ data: { name, mime, data: bytes } });
    await logOperation({
      request,
      action: "admin.emoji.add",
      outcome: "success",
      detail: { name, mime, size: file.size },
    });
    return data({ ok: true, added: name });
  }

  // ✅ 申請の承認：ショートコードは管理者がここで決定する（希望名はプリフィルされるだけ）。
  if (intent === "approve") {
    const id = String(formData.get("id") || "");
    const name = String(formData.get("name") || "").trim().toLowerCase();
    const req = await db.customEmojiRequest.findUnique({ where: { id } });
    if (!req) return data({ error: "対象の申請が見つかりません（既に処理済みかもしれません）" }, { status: 404 });
    if (!isValidEmojiName(name)) {
      return data({ error: "ショートコードは英小文字・数字・_・- の1〜32文字で入力してください（\"request\" は予約語）" }, { status: 400 });
    }
    const dup = await db.customEmoji.findUnique({ where: { name }, select: { id: true } });
    if (dup) return data({ error: `:${name}: は既に登録されています。別のショートコードを入力してください。` }, { status: 400 });

    // 承認＝絵文字の作成と申請の削除をまとめて（片方だけ成功して宙に浮かないように）。
    await db.$transaction([
      db.customEmoji.create({ data: { name, mime: req.mime, data: req.data } }),
      db.customEmojiRequest.delete({ where: { id } }),
    ]);
    await logOperation({
      request,
      action: "admin.emoji.approve",
      outcome: "success",
      detail: { name, suggestedName: req.suggestedName, requesterXId: req.requesterXId, mime: req.mime },
    });
    return data({ ok: true, added: name });
  }

  // ❌ 申請の却下：申請行を消すだけ（経緯は監査ログに残る）。
  if (intent === "reject") {
    const id = String(formData.get("id") || "");
    const req = await db.customEmojiRequest.findUnique({ where: { id }, select: { id: true, suggestedName: true, requesterXId: true } });
    if (!req) return data({ error: "対象の申請が見つかりません（既に処理済みかもしれません）" }, { status: 404 });
    await db.customEmojiRequest.delete({ where: { id } });
    await logOperation({
      request,
      action: "admin.emoji.reject",
      outcome: "success",
      detail: { suggestedName: req.suggestedName, requesterXId: req.requesterXId },
    });
    return data({ ok: true, rejected: true });
  }

  if (intent === "delete") {
    const id = String(formData.get("id") || "");
    const emoji = await db.customEmoji.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!emoji) return data({ error: "対象の絵文字が見つかりません（既に削除済みかもしれません）" }, { status: 404 });
    await db.customEmoji.delete({ where: { id } });
    await logOperation({
      request,
      action: "admin.emoji.delete",
      outcome: "success",
      detail: { name: emoji.name },
    });
    return data({ ok: true, deleted: emoji.name });
  }

  return data({ error: "不明な操作です" }, { status: 400 });
}

export default function AdminEmoji() {
  const { emojis, requests } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>() as
    | { error?: string; added?: string; deleted?: string; rejected?: boolean }
    | undefined;
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";

  // 追加が成功したらフォームを空に戻す（file input は非制御なので key で作り直す）。
  const [formKey, setFormKey] = React.useState(0);
  React.useEffect(() => {
    if (actionData?.added) setFormKey((k) => k + 1);
  }, [actionData?.added]);

  const inputCls =
    "w-full bg-slate-900/60 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500";

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2">
          <Link to="/admin" className="inline-flex items-center gap-1 text-sm text-slate-400 hover:text-indigo-400">
            <ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />管理ダッシュボード
          </Link>
          <span className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-200">
            <FaceSmileIcon className="w-5 h-5 shrink-0 text-indigo-400" aria-hidden="true" />カスタム絵文字
          </span>
        </div>

        <p className="text-xs text-slate-400 leading-relaxed">
          チャットで <span className="text-slate-300 font-semibold">:名前:</span> と書くと画像に展開されるカスタム絵文字を管理します。
          GIF アニメも使えます（GIF / PNG / WebP / JPEG、上限 {MAX_EMOJI_BYTES / 1024}KB）。
          追加・削除は各参加者のページ再読み込み後に反映されます。
        </p>

        {/* フィードバック */}
        {actionData?.error && (
          <div className="flex items-start gap-2 bg-rose-900/30 border border-rose-800 text-rose-300 text-sm rounded-lg px-4 py-3">
            <ExclamationTriangleIcon className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{actionData.error}</span>
          </div>
        )}
        {actionData?.added && (
          <div className="flex items-center gap-2 bg-emerald-900/30 border border-emerald-800 text-emerald-300 text-sm rounded-lg px-4 py-3">
            <CheckCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />:{actionData.added}: を追加しました。
          </div>
        )}
        {actionData?.deleted && (
          <div className="flex items-center gap-2 bg-emerald-900/30 border border-emerald-800 text-emerald-300 text-sm rounded-lg px-4 py-3">
            <CheckCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />:{actionData.deleted}: を削除しました。
          </div>
        )}
        {actionData?.rejected && (
          <div className="flex items-center gap-2 bg-emerald-900/30 border border-emerald-800 text-emerald-300 text-sm rounded-lg px-4 py-3">
            <CheckCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />申請を却下しました。
          </div>
        )}

        {/* 🙋 ユーザーからの登録申請。ショートコードはここで管理者が決定して承認する */}
        {requests.length > 0 && (
          <div className="bg-slate-800/60 border border-indigo-700/50 rounded-xl p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-200">
              登録申請（{requests.length}件）
              <span className="ml-2 text-[11px] font-normal text-slate-500">ショートコードを決めて承認してください</span>
            </h2>
            <ul className="divide-y divide-slate-700/60">
              {requests.map((r) => (
                <li key={r.id} className="py-3">
                  <Form method="post" className="flex flex-col sm:flex-row sm:items-center gap-3">
                    <input type="hidden" name="id" value={r.id} />
                    <div className="flex items-center gap-3 min-w-0 sm:flex-1">
                      <img src={r.dataUrl} alt="申請された絵文字" className="w-10 h-10 object-contain shrink-0 bg-slate-900/60 rounded" />
                      <div className="min-w-0">
                        <p className="text-xs text-slate-300 truncate">
                          申請者: <span className="font-semibold">{r.requesterName || r.requesterXId}</span>
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {r.mime} ・ {new Date(r.createdAt).toLocaleString("ja-JP")}
                          {r.suggestedName && <> ・ 希望: <span className="font-mono text-slate-400">:{r.suggestedName}:</span></>}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {/* ショートコード（最終決定は管理者）。希望があればプリフィル */}
                      <input
                        name="name"
                        defaultValue={r.suggestedName ?? ""}
                        placeholder="shortcode"
                        autoComplete="off"
                        pattern="[a-z0-9_-]{1,32}"
                        title="英小文字・数字・_・- の1〜32文字"
                        className="w-36 bg-slate-900/60 border border-slate-600 rounded-lg px-2.5 py-1.5 text-sm font-mono text-white focus:outline-none focus:border-indigo-500"
                      />
                      <button type="submit" name="intent" value="approve" className="bg-indigo-600 hover:bg-indigo-500 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors">承認</button>
                      <button
                        type="submit"
                        name="intent"
                        value="reject"
                        formNoValidate
                        onClick={(ev) => { if (!confirm("この申請を却下しますか？（画像は破棄されます）")) ev.preventDefault(); }}
                        className="border border-slate-600 hover:border-rose-500 hover:text-rose-300 text-slate-400 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors"
                      >
                        却下
                      </button>
                    </div>
                  </Form>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* 追加フォーム。ファイルを送るので multipart 必須 */}
        <Form key={formKey} method="post" encType="multipart/form-data" className="bg-slate-800/60 border border-slate-700 rounded-xl p-5 space-y-4">
          <input type="hidden" name="intent" value="add" />
          <h2 className="text-sm font-bold text-slate-200">絵文字を追加</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-400 mb-1">名前（ショートコード）</label>
              <input
                name="name"
                placeholder="thinking_face"
                autoComplete="off"
                pattern="[a-z0-9_-]{1,32}"
                title="英小文字・数字・_・- の1〜32文字"
                className={inputCls}
              />
              <p className="text-[11px] text-slate-500 mt-1">チャットでは :名前: で入力します</p>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-400 mb-1">画像（GIF / PNG / WebP / JPEG）</label>
              <input
                name="file"
                type="file"
                accept="image/gif,image/png,image/webp,image/jpeg"
                className="w-full text-sm text-slate-300 file:mr-3 file:px-3 file:py-2 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-200 file:text-xs file:font-bold hover:file:bg-slate-600 file:cursor-pointer"
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={busy}
            className="w-full bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 py-3 rounded-xl font-bold transition-colors inline-flex items-center justify-center gap-2"
          >
            <ArrowUpTrayIcon className="w-5 h-5 shrink-0" aria-hidden="true" />{busy ? "アップロード中..." : "追加"}
          </button>
        </Form>

        {/* 登録済み一覧 */}
        <div className="bg-slate-800/60 border border-slate-700 rounded-xl p-5 space-y-3">
          <h2 className="text-sm font-bold text-slate-200">登録済み（{emojis.length}件）</h2>
          {emojis.length === 0 ? (
            <p className="text-xs text-slate-500">まだカスタム絵文字がありません。</p>
          ) : (
            <ul className="divide-y divide-slate-700/60">
              {emojis.map((e) => (
                <li key={e.id} className="flex items-center gap-3 py-2.5">
                  <img src={e.src} alt={`:${e.name}:`} className="w-8 h-8 object-contain shrink-0 bg-slate-900/60 rounded" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-slate-200 font-mono truncate">:{e.name}:</p>
                    <p className="text-[11px] text-slate-500">{e.mime} ・ {new Date(e.createdAt).toLocaleDateString("ja-JP")}</p>
                  </div>
                  <Form
                    method="post"
                    onSubmit={(ev) => { if (!confirm(`:${e.name}: を削除しますか？チャットに残っている :${e.name}: は文字のまま表示されるようになります。`)) ev.preventDefault(); }}
                  >
                    <input type="hidden" name="intent" value="delete" />
                    <input type="hidden" name="id" value={e.id} />
                    <button type="submit" className="shrink-0 text-slate-500 hover:text-rose-400 p-1.5" aria-label={`:${e.name}: を削除`}>
                      <TrashIcon className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </Form>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
