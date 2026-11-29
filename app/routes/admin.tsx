import * as React from "react";
import { data, redirect, useLoaderData, Link, Form, useSubmit } from "react-router";
import crypto from "crypto";
import { useConfirm, usePrompt } from "~/components/alert";
import {
  KeyIcon,
  EyeIcon,
  NoSymbolIcon,
  TrashIcon,
  PlusIcon,
  ClipboardDocumentIcon,
  ArrowRightStartOnRectangleIcon,
  TicketIcon,
  ShieldExclamationIcon,
  ClockIcon,
  UsersIcon,
  LockOpenIcon,
  SignalIcon,
  LockClosedIcon,
  DocumentMagnifyingGlassIcon,
  EnvelopeIcon,
  FaceSmileIcon,
} from "@heroicons/react/24/outline";
import { getRoomService } from "~/utils/livekit.server";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { createRegistrationToken } from "~/utils/registration.server";
import { suspendUser, unsuspendUser, deleteUserAccount } from "~/utils/account.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/admin";
import { formatJst } from "~/utils/datetime";
import { Avatar } from "~/components/avatar";

// 管理者パスワードの定数時間比較（タイミング攻撃対策）。長さ不一致・非文字列は不一致扱い。
function timingSafeStrEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// 日時は共通ユーティリティ formatJst（JST固定）へ委譲する。
const fmt = (value: Date | string | null | undefined) => formatJst(value);

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) {
    return { isAdmin: false as const };
  }

  const [activeSpaces, endedSpaces, tokens, users] = await Promise.all([
    db.space.findMany({ where: { endedAt: null }, include: { user: true }, orderBy: { createdAt: "desc" } }),
    db.space.findMany({ where: { endedAt: { not: null } }, include: { user: true }, orderBy: { endedAt: "desc" }, take: 20 }),
    db.registrationToken.findMany({ orderBy: { createdAt: "desc" } }),
    db.user.findMany({ orderBy: { createdAt: "desc" } }),
  ]);

  // 参加者数は N+1 を避け、対象スペースをまとめて groupBy で集計する。
  const activeCounts = await db.spaceParticipant.groupBy({
    by: ["spaceId"],
    where: { spaceId: { in: activeSpaces.map((s) => s.id) } },
    _count: true,
  });
  const countBySpace = new Map(activeCounts.map((c) => [c.spaceId, c._count]));
  const activeView = activeSpaces.map((s) => ({
    id: s.id,
    name: s.name,
    hostName: s.user.name,
    hostUsername: s.user.username,
    isListed: s.isListed,
    participantCount: countBySpace.get(s.id) ?? 0,
    createdAtLabel: fmt(s.createdAt),
  }));

  const endedView = endedSpaces.map((s) => ({
    id: s.id,
    name: s.name,
    hostName: s.user.name,
    hostUsername: s.user.username,
    totalParticipants: s.totalParticipants,
    endedAtLabel: fmt(s.endedAt),
  }));

  // 👥 登録ユーザー一覧。スペース数は N+1 を避けて groupBy でまとめて集計する
  //    （稼働中の部屋の参加者数カウントと同じ方針）。
  const [spaceTotals, spaceActive] = await Promise.all([
    db.space.groupBy({ by: ["userId"], _count: true }),
    db.space.groupBy({ by: ["userId"], where: { endedAt: null }, _count: true }),
  ]);
  const totalByUser = new Map(spaceTotals.map((s) => [s.userId, s._count]));
  const activeByUser = new Map(spaceActive.map((s) => [s.userId, s._count]));
  const userView = users.map((u) => ({
    id: u.id,
    xId: u.xId,
    name: u.name,
    username: u.username,
    profileImageUrl: u.profileImageUrl,
    email: u.email,
    spaceCount: totalByUser.get(u.id) ?? 0,
    activeSpaceCount: activeByUser.get(u.id) ?? 0,
    suspendedAtLabel: u.suspendedAt ? fmt(u.suspendedAt) : null,
    suspendedReason: u.suspendedReason,
    // 規約同意の記録（§3.6）。規約導入前に登録したユーザーは null になる。
    agreedTermsVersion: u.agreedTermsVersion,
    agreedAtLabel: u.agreedAt ? fmt(u.agreedAt) : null,
    followingUpdatedAtLabel: u.followingUpdatedAt ? fmt(u.followingUpdatedAt) : null,
    createdAtLabel: fmt(u.createdAt),
  }));

  const now = Date.now();
  const tokenView = tokens.map((t) => ({
    id: t.id,
    token: t.token,
    status: (t.usedAt ? "used" : t.expiresAt && new Date(t.expiresAt).getTime() < now ? "expired" : "active") as
      | "used"
      | "expired"
      | "active",
    usedByXId: t.usedByXId,
    usedAtLabel: t.usedAt ? fmt(t.usedAt) : null,
    expiresAtLabel: t.expiresAt ? fmt(t.expiresAt) : "無期限",
    createdAtLabel: fmt(t.createdAt),
  }));

  return { isAdmin: true as const, activeSpaces: activeView, endedSpaces: endedView, tokens: tokenView, users: userView };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  // 🔑 ログイン：サーバー管理者パスワードで認証
  if (intent === "login") {
    const password = formData.get("password");
    if (!timingSafeStrEqual(password, process.env.SERVER_ADMIN_PASSWORD)) {
      await logOperation({ request, action: "admin.login", outcome: "failure", message: "管理者パスワード不一致" });
      return data({ error: "管理者パスワードが正しくありません。" }, { status: 400 });
    }
    session.set("isAdmin", true);
    // 管理者の確認入室で使う安定した LiveKit identity 用（参加者一覧には管理者として表示される）
    session.set("adminId", crypto.randomBytes(8).toString("hex"));
    await logOperation({ request, action: "admin.login", outcome: "success" });
    return redirect("/admin", { headers: { "Set-Cookie": await commitSession(session) } });
  }

  // ここから先は管理者のみ
  if (session.get("isAdmin") !== true) return redirect("/admin");

  if (intent === "admin-logout") {
    await logOperation({ request, action: "admin.logout", outcome: "success" });
    session.unset("isAdmin");
    session.unset("adminId");
    return redirect("/admin", { headers: { "Set-Cookie": await commitSession(session) } });
  }

  // 🎟️ 使い捨てトークン発行（発行時に期限を選択）
  if (intent === "generate-token") {
    const ttl = formData.get("ttl") as string;
    const map: Record<string, number> = { "1h": 3600e3, "24h": 86400e3, "7d": 7 * 86400e3, "30d": 30 * 86400e3 };
    const ttlMs = map[ttl] ?? map["24h"];
    const token = await createRegistrationToken(ttlMs);
    await logOperation({ request, action: "admin.token.generate", outcome: "success", target: { type: "registrationToken", id: token.id }, detail: { ttl } });
    return data({ ok: true });
  }

  if (intent === "delete-token") {
    const id = formData.get("tokenId") as string;
    if (id) await db.registrationToken.deleteMany({ where: { id } });
    await logOperation({ request, action: "admin.token.delete", outcome: "success", target: { type: "registrationToken", id } });
    return data({ ok: true });
  }

  // 🚫 アカウントの凍結／解除。凍結すると開催中のスペースも強制終了される（account.server）。
  if (intent === "suspend-user" || intent === "unsuspend-user") {
    const userId = formData.get("userId") as string;
    const target = await db.user.findUnique({ where: { id: userId }, select: { id: true, username: true } });
    if (!target) return data({ error: "対象のユーザーが見つかりません。" }, { status: 404 });

    if (intent === "suspend-user") {
      const reason = (formData.get("reason") as string) ?? null;
      const { endedSpaceIds } = await suspendUser(target.id, reason);
      await logOperation({
        request,
        action: "admin.user.suspend",
        outcome: "success",
        target: { type: "user", id: target.id, name: target.username },
        detail: { reason: reason?.trim() || null, endedSpaces: endedSpaceIds.length },
      });
    } else {
      await unsuspendUser(target.id);
      await logOperation({
        request,
        action: "admin.user.unsuspend",
        outcome: "success",
        target: { type: "user", id: target.id, name: target.username },
      });
    }
    return data({ ok: true });
  }

  // 🗑️ アカウント削除（不可逆）。スペース・フォロー・購読情報ごと消える。
  if (intent === "delete-user") {
    const userId = formData.get("userId") as string;
    const target = await db.user.findUnique({ where: { id: userId }, select: { id: true, xId: true, username: true } });
    if (!target) return data({ error: "対象のユーザーが見つかりません。" }, { status: 404 });
    await deleteUserAccount(target);
    await logOperation({
      request,
      action: "admin.user.delete",
      outcome: "success",
      target: { type: "user", id: target.id, name: target.username },
    });
    return data({ ok: true });
  }

  // 🛑 任意の稼働中スペースを強制終了（閉じ忘れ対策）。
  //   spaces.$id の close-room と同じ順序：先に endedAt を確定してから LiveKit ルーム削除。
  if (intent === "close-room") {
    const spaceId = formData.get("spaceId") as string;
    const space = await db.space.findUnique({ where: { id: spaceId } });
    if (space && !space.endedAt) {
      const total = await db.spaceParticipant.count({ where: { spaceId } });
      await db.space.update({ where: { id: spaceId }, data: { endedAt: new Date(), totalParticipants: total } });
      const svc = getRoomService();
      try { await svc.deleteRoom(spaceId); } catch (e) { /* 既に無い等は無視 */ }
      // 管理者による強制終了は監査対象。他の管理操作（login/token）と同形式で記録する。
      await logOperation({
        request,
        action: "admin.space.close",
        outcome: "success",
        target: { type: "space", id: spaceId, name: space.name },
        detail: { totalParticipants: total },
      });
    }
    return data({ ok: true });
  }

  return data({ ok: true });
}

export default function Admin({ actionData }: Route.ComponentProps) {
  const loaderData = useLoaderData<typeof loader>();

  if (!loaderData.isAdmin) {
    return <AdminLogin error={(actionData as any)?.error} />;
  }

  return <AdminDashboard {...loaderData} />;
}

function AdminLogin({ error }: { error?: string }) {
  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-slate-800 border border-slate-700 p-6 sm:p-8 rounded-xl shadow-2xl space-y-6">
        <div className="text-center space-y-2">
          <ShieldExclamationIcon className="w-9 h-9 mx-auto text-indigo-400" aria-hidden="true" />
          <h1 className="text-xl font-bold text-slate-100">サーバー管理者ログイン</h1>
          <p className="text-xs text-slate-400">この画面はサーバー管理者専用です。</p>
        </div>
        <Form method="post" className="space-y-4">
          <input type="hidden" name="intent" value="login" />
          <input
            type="password"
            name="password"
            placeholder="••••••••"
            required
            autoFocus
            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          {error && <p className="text-xs text-rose-400">{error}</p>}
          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-lg transition-all text-sm active:scale-[0.99]"
          >
            <KeyIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            ログイン
          </button>
        </Form>
        <div className="text-center">
          <Link to="/spaces" className="text-xs text-slate-500 hover:text-slate-300">← アプリに戻る</Link>
        </div>
      </div>
    </div>
  );
}

type LoaderOk = Extract<Awaited<ReturnType<typeof loader>>, { isAdmin: true }>;

function AdminDashboard({ activeSpaces, endedSpaces, tokens, users }: LoaderOk) {
  const submit = useSubmit();
  const confirmDialog = useConfirm();
  const promptDialog = usePrompt();
  // 確認モーダル(非同期)で承諾されたときだけフォームを送信するための onSubmit ハンドラを生成する。
  const confirmSubmit = (message: string, opts?: { title?: string; confirmLabel?: string }) => async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog(message, { variant: "error", ...opts })) submit(form);
  };
  // 凍結は理由（任意）を入力させてから送信する。理由は hidden の reason へ書き込む。
  const promptSuspend = (username: string) => async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const reason = await promptDialog(
      `@${username} を凍結しますか？\n\n開催中のスペースは強制終了され、ログイン後もスペースの作成・入室ができなくなります。凍結はいつでも解除できます。`,
      { title: "アカウントの凍結", variant: "warning", confirmLabel: "凍結する", placeholder: "理由（任意・管理画面に表示されます）" }
    );
    if (reason === null) return; // キャンセル
    const field = form.elements.namedItem("reason") as HTMLInputElement | null;
    if (field) field.value = reason;
    submit(form);
  };
  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-4xl mx-auto space-y-8">
        {/* ヘッダー */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-2">
            <ShieldExclamationIcon className="w-6 h-6 shrink-0 text-indigo-400" aria-hidden="true" />
            管理者ダッシュボード
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/admin/smtp"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
            >
              <EnvelopeIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              SMTP設定
            </Link>
            <Link
              to="/admin/emoji"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
            >
              <FaceSmileIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              カスタム絵文字
            </Link>
            <Link
              to="/admin/logs"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
            >
              <DocumentMagnifyingGlassIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              監査ログ
            </Link>
            <Link
              to="/admin/retention"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
            >
              <ClockIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              ログ保存期間
            </Link>
            <Form method="post">
              <input type="hidden" name="intent" value="admin-logout" />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
              >
                <ArrowRightStartOnRectangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                ログアウト
              </button>
            </Form>
          </div>
        </div>

        {/* 稼働中の部屋 */}
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-2"><SignalIcon className="w-5 h-5 shrink-0 text-emerald-400" aria-hidden="true" />稼働中の部屋（{activeSpaces.length}）</h2>
          {activeSpaces.length === 0 ? (
            <p className="text-slate-500 text-sm">稼働中の部屋はありません。</p>
          ) : (
            <ul className="space-y-3">
              {activeSpaces.map((s) => (
                <li key={s.id} className="bg-slate-800 border border-slate-700 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold truncate">{s.name}{!s.isListed && <span className="ml-2 text-xs text-slate-500 inline-flex items-center gap-1 align-[-1px]"><LockClosedIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />非公開</span>}</p>
                    <p className="text-xs text-slate-400 mt-1">
                      Host: @{s.hostUsername}
                      <span className="mx-2 text-slate-600">·</span>
                      <UsersIcon className="w-3.5 h-3.5 inline align-[-2px]" aria-hidden="true" /> {s.participantCount}
                      <span className="mx-2 text-slate-600">·</span>
                      <ClockIcon className="w-3.5 h-3.5 inline align-[-2px]" aria-hidden="true" /> {s.createdAtLabel}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Link
                      to={`/spaces/${s.id}?spy=1`}
                      className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-indigo-700 bg-indigo-900/40 hover:bg-indigo-900/70 text-indigo-200 transition-colors"
                    >
                      <EyeIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      確認入室
                    </Link>
                    <Form method="post" onSubmit={confirmSubmit(`「${s.name}」を強制終了しますか？`, { title: "スペースの強制終了", confirmLabel: "強制終了する" })}>
                      <input type="hidden" name="intent" value="close-room" />
                      <input type="hidden" name="spaceId" value={s.id} />
                      <button
                        type="submit"
                        className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-rose-800 bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 transition-colors"
                      >
                        <NoSymbolIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                        強制終了
                      </button>
                    </Form>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 👥 登録ユーザー一覧 */}
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-2">
            <UsersIcon className="w-5 h-5 shrink-0 text-sky-400" aria-hidden="true" />
            登録ユーザー（{users.length}）
          </h2>
          {users.length === 0 ? (
            <p className="text-slate-500 text-sm">登録済みのユーザーはいません。</p>
          ) : (
            <ul className="space-y-2">
              {users.map((u) => (
                <li
                  key={u.id}
                  className="bg-slate-800 border border-slate-700 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <Avatar src={u.profileImageUrl} className="w-10 h-10 rounded-full shrink-0" />
                    <div className="min-w-0">
                      <p className="font-semibold truncate">
                        {u.name}
                        <span className="ml-2 text-xs font-normal text-slate-400">@{u.username}</span>
                        {u.suspendedAtLabel && (
                          <span className="ml-2 inline-flex items-center gap-1 align-[1px] text-[10px] font-bold px-2 py-0.5 rounded-full border border-rose-700 bg-rose-900/50 text-rose-300">
                            <NoSymbolIcon className="w-3 h-3 shrink-0" aria-hidden="true" />
                            凍結中
                          </span>
                        )}
                      </p>
                      <p className="text-[11px] text-slate-500 mt-0.5 wrap-break-word">
                        {u.email ? (
                          <span className="inline-flex items-center gap-1">
                            <EnvelopeIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            {u.email}
                          </span>
                        ) : (
                          <span className="text-slate-600">メール登録なし（トークン登録）</span>
                        )}
                        <span className="mx-2 text-slate-600">·</span>
                        X:{u.xId}
                      </p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        <ClockIcon className="w-3.5 h-3.5 inline align-[-2px]" aria-hidden="true" /> 登録: {u.createdAtLabel}
                        <span className="mx-2 text-slate-600">·</span>
                        スペース {u.spaceCount} 件{u.activeSpaceCount > 0 && <span className="text-emerald-400 font-bold">（開催中 {u.activeSpaceCount}）</span>}
                        <span className="mx-2 text-slate-600">·</span>
                        𝕏同期: {u.followingUpdatedAtLabel ?? "未同期"}
                      </p>
                      <p className="text-[11px] mt-1">
                        {u.agreedTermsVersion ? (
                          <span className="text-emerald-400">規約同意: {u.agreedTermsVersion}（{u.agreedAtLabel}）</span>
                        ) : (
                          <span className="text-amber-400" title="規約の導入前に登録されたユーザーです">規約同意の記録なし</span>
                        )}
                      </p>
                      {u.suspendedAtLabel && (
                        <p className="text-[11px] text-rose-300 mt-1 wrap-break-word">
                          凍結: {u.suspendedAtLabel}
                          {u.suspendedReason && <span className="text-rose-400/80">（理由: {u.suspendedReason}）</span>}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0 self-end sm:self-auto">
                    {/* 監査ログの絞り込みへ。/admin/logs はアカウント（username/xId/userId）で横断検索できる（§6.8）。 */}
                    <Link
                      to={`/admin/logs?account=${encodeURIComponent(u.username)}`}
                      className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full border border-slate-700 bg-slate-900 hover:bg-slate-700 text-slate-300 transition-colors"
                    >
                      <DocumentMagnifyingGlassIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      ログ
                    </Link>

                    {u.suspendedAtLabel ? (
                      <Form method="post" onSubmit={confirmSubmit(`@${u.username} の凍結を解除しますか？`, { title: "凍結の解除", confirmLabel: "解除する" })}>
                        <input type="hidden" name="intent" value="unsuspend-user" />
                        <input type="hidden" name="userId" value={u.id} />
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-emerald-800 bg-emerald-900/40 hover:bg-emerald-900/70 text-emerald-300 transition-colors"
                        >
                          <LockOpenIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          凍結解除
                        </button>
                      </Form>
                    ) : (
                      <Form method="post" onSubmit={promptSuspend(u.username)}>
                        <input type="hidden" name="intent" value="suspend-user" />
                        <input type="hidden" name="userId" value={u.id} />
                        {/* 理由はモーダルで入力し、hidden へ書き込んでから送信する */}
                        <input type="hidden" name="reason" value="" />
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-amber-800 bg-amber-900/40 hover:bg-amber-900/70 text-amber-300 transition-colors"
                        >
                          <NoSymbolIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          凍結
                        </button>
                      </Form>
                    )}

                    <Form
                      method="post"
                      onSubmit={confirmSubmit(
                        `@${u.username} のアカウントを完全に削除しますか？\n\nこのユーザーのスペース（${u.spaceCount} 件）、通知フォロー、プッシュ通知の購読情報もすべて削除されます。この操作は取り消せません。`,
                        { title: "アカウントの削除", confirmLabel: "完全に削除する" }
                      )}
                    >
                      <input type="hidden" name="intent" value="delete-user" />
                      <input type="hidden" name="userId" value={u.id} />
                      <button
                        type="submit"
                        className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-rose-800 bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 transition-colors"
                      >
                        <TrashIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                        削除
                      </button>
                    </Form>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 登録トークン */}
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-2">
            <TicketIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            ホスト登録トークン
          </h2>
          <p className="text-xs text-slate-500">
            新しいホストにこのコードを渡します。<strong className="text-slate-300">一度使うと失効</strong>し、期限が切れても使えなくなります。
          </p>

          <Form method="post" className="flex flex-wrap items-center gap-2 bg-slate-800 border border-slate-700 rounded-xl p-4">
            <input type="hidden" name="intent" value="generate-token" />
            <label className="text-sm text-slate-300">有効期限</label>
            <select
              name="ttl"
              defaultValue="24h"
              className="bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white"
            >
              <option value="1h">1時間</option>
              <option value="24h">24時間</option>
              <option value="7d">7日</option>
              <option value="30d">30日</option>
            </select>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-4 py-2 rounded-lg transition-colors text-sm active:scale-[0.99]"
            >
              <PlusIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              発行する
            </button>
          </Form>

          {tokens.length === 0 ? (
            <p className="text-slate-500 text-sm">まだトークンはありません。</p>
          ) : (
            <ul className="space-y-2">
              {tokens.map((t) => (
                <li key={t.id} className="bg-slate-800 border border-slate-700 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0 flex items-start sm:items-center gap-3">
                    <TokenStatusBadge status={t.status} />
                    <div className="min-w-0">
                      <code className="font-mono text-sm text-slate-100 tracking-wider break-all">{t.token}</code>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {t.status === "used"
                          ? `使用済み: ${t.usedAtLabel}${t.usedByXId ? `（X:${t.usedByXId}）` : ""}`
                          : `期限: ${t.expiresAtLabel}`}
                        <span className="mx-2 text-slate-600">·</span>
                        発行: {t.createdAtLabel}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {t.status === "active" && <CopyButton value={t.token} />}
                    <Form method="post" onSubmit={confirmSubmit("このトークンを削除しますか？", { title: "トークンの削除", confirmLabel: "削除する" })}>
                      <input type="hidden" name="intent" value="delete-token" />
                      <input type="hidden" name="tokenId" value={t.id} />
                      <button
                        type="submit"
                        aria-label="削除"
                        className="inline-flex items-center justify-center p-2 rounded-full border border-slate-700 bg-slate-900 hover:bg-slate-700 text-slate-400 hover:text-rose-300 transition-colors"
                      >
                        <TrashIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      </button>
                    </Form>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 最近終了した部屋 */}
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-2"><ClockIcon className="w-5 h-5 shrink-0" aria-hidden="true" />最近終了した部屋</h2>
          {endedSpaces.length === 0 ? (
            <p className="text-slate-500 text-sm">終了した部屋はありません。</p>
          ) : (
            <ul className="space-y-2">
              {endedSpaces.map((s) => (
                <li key={s.id} className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm truncate">{s.name}</p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Host: @{s.hostUsername}
                      <span className="mx-2 text-slate-600">·</span>
                      <UsersIcon className="w-3.5 h-3.5 inline align-[-2px]" aria-hidden="true" /> {s.totalParticipants}
                      <span className="mx-2 text-slate-600">·</span>
                      終了: {s.endedAtLabel}
                    </p>
                  </div>
                  <Link to={`/spaces/${s.id}`} className="text-xs text-slate-400 hover:text-indigo-400 shrink-0">詳細</Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function TokenStatusBadge({ status }: { status: "used" | "expired" | "active" }) {
  const map = {
    active: { label: "有効", cls: "border-emerald-700 bg-emerald-900/40 text-emerald-300" },
    used: { label: "使用済み", cls: "border-slate-600 bg-slate-700/40 text-slate-400" },
    expired: { label: "期限切れ", cls: "border-amber-700 bg-amber-900/30 text-amber-300" },
  }[status];
  return <span className={`shrink-0 text-[11px] font-bold px-2 py-1 rounded-full border ${map.cls}`}>{map.label}</span>;
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch { /* クリップボード不可 */ }
      }}
      className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border border-slate-600 bg-slate-900 hover:bg-slate-700 text-slate-200 transition-colors"
    >
      <ClipboardDocumentIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
      {copied ? "コピー済み" : "コピー"}
    </button>
  );
}
