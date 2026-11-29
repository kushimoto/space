import * as React from "react";
import { data, redirect, useLoaderData, Link, Form, useNavigation, useSubmit } from "react-router";
import { useConfirm } from "~/components/alert";
import { NotifyFollowCard } from "~/components/host-card";
import {
  Cog6ToothIcon,
  ArrowLeftIcon,
  ClockIcon,
  UsersIcon,
  LockClosedIcon,
  TrashIcon,
  ArrowPathIcon,
  ArrowRightIcon,
  ArrowRightStartOnRectangleIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { StarIcon as StarIconSolid } from "@heroicons/react/24/solid";
import { getSessionFromRequest, destroySession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { logOperation } from "~/utils/log.server";
import { formatJst } from "~/utils/datetime";
import { deleteUserAccount } from "~/utils/account.server";
import { SuspendedNotice } from "~/components/suspended-notice";
import type { Route } from "./+types/account";
import { Avatar } from "~/components/avatar";

// 📥 アカウント管理画面のデータ取得（ログイン中のホスト本人専用）
export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");
  if (!userId) return redirect("/auth/twitter?redirectTo=/account");

  const user = await db.user.findUnique({ where: { id: userId } });
  // アカウントが（別端末で削除された等で）存在しない場合はセッションを破棄して追い返す
  if (!user) {
    return redirect("/", { headers: { "Set-Cookie": await destroySession(session) } });
  }

  // 🚫 凍結中はアカウント管理も開かせない（§3.7）。解除の問い合わせ先は凍結画面に出す。
  if (user.suspendedAt) {
    return { suspended: true as const, suspendedReason: user.suspendedReason };
  }

  // 🕑 スペース履歴 = 終了済み（endedAt あり）のスペース。新しい順。
  const endedSpaces = await db.space.findMany({
    where: { userId: user.id, endedAt: { not: null } },
    orderBy: { endedAt: "desc" },
  });
  // 開催中スペース数（削除時の注意喚起にも使う）
  const activeSpaceCount = await db.space.count({
    where: { userId: user.id, endedAt: null },
  });

  // ⭐ 通知フォロー：本人が「通知を受け取る側」として登録しているホストたち
  const notifyFollows = await db.notifyFollow.findMany({
    where: { followerXId: user.xId },
    orderBy: { createdAt: "desc" },
  });

  // 𝕏 X連携フォロー：入室制御用に同期した「Xでフォロー中」の相手（IDのみ保持）
  const xFollowingCount = await db.xFollowing.count({ where: { hostXId: user.xId } });

  return { suspended: false as const, suspendedReason: null, user, endedSpaces, activeSpaceCount, notifyFollows, xFollowingCount };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");
  if (!userId) return redirect("/auth/twitter?redirectTo=/account");

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) {
    return redirect("/", { headers: { "Set-Cookie": await destroySession(session) } });
  }

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  // 🗑️ スペース履歴の削除（本人のスペースのみ）
  if (intent === "delete-space") {
    const spaceId = formData.get("spaceId") as string;
    if (spaceId) await db.space.deleteMany({ where: { id: spaceId, userId: user.id } });
    await logOperation({
      request,
      action: "account.delete-space",
      outcome: "success",
      target: { type: "space", id: spaceId },
    });
    return data({ ok: true });
  }

  // ⭐ 通知フォローの解除
  if (intent === "unfollow-notify") {
    const hostXId = formData.get("hostXId") as string;
    if (hostXId) await db.notifyFollow.deleteMany({ where: { followerXId: user.xId, hostXId } });
    await logOperation({
      request,
      action: "account.unfollow-notify",
      outcome: "success",
      detail: { hostXId },
    });
    return data({ ok: true });
  }

  // ⚠️ アカウント削除（不可逆）。ユーザー名の入力一致を必須にする。
  if (intent === "delete-account") {
    const confirmName = (formData.get("confirmUsername") as string)?.trim();
    if (confirmName !== user.username) {
      await logOperation({
        request,
        action: "account.delete",
        outcome: "denied",
        target: { type: "user", id: user.id, name: user.username },
      });
      return data({ error: "確認のユーザー名が一致しません。" }, { status: 400 });
    }
    // 後始末（Cascade されない NotifyFollow / PushSubscription の削除、開催中ルームの停止）は
    // 管理者による削除と共通の deleteUserAccount に集約している（§3.7）。
    await deleteUserAccount(user);
    await logOperation({
      request,
      action: "account.delete",
      outcome: "success",
      target: { type: "user", id: user.id, name: user.username },
    });
    // セッションを完全破棄してトップへ
    return redirect("/", { headers: { "Set-Cookie": await destroySession(session) } });
  }

  return data({ ok: true });
}

// 日時は共通ユーティリティ formatJst（JST固定）へ委譲する。
// 従来はタイムゾーン未指定でサーバーTZに依存していた（他画面と不一致だった）のを是正。
const formatDate = (value: string | null) => formatJst(value);

export default function Account({ actionData }: Route.ComponentProps) {
  const loaderData = useLoaderData<typeof loader>();
  if (loaderData.suspended) return <SuspendedNotice reason={loaderData.suspendedReason} />;
  return <AccountSettings actionData={actionData} />;
}

// 設定本体。凍結判定は親で済ませる（凍結時にフック数が変わらないようにするため）。
function AccountSettings({ actionData }: { actionData: Route.ComponentProps["actionData"] }) {
  const loaderData = useLoaderData<typeof loader>();
  if (loaderData.suspended) throw new Error("unreachable: 凍結判定は親で処理済み");
  const { user, endedSpaces, activeSpaceCount, notifyFollows, xFollowingCount } = loaderData;
  const navigation = useNavigation();
  const submit = useSubmit();
  const confirmDialog = useConfirm();
  // 確認モーダル(非同期)で承諾されたときだけフォームを送信する onSubmit ハンドラ。
  const handleDeleteHistory = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog("この履歴を削除しますか？", { title: "履歴の削除", variant: "error", confirmLabel: "削除する" })) {
      submit(form);
    }
  };

  const [confirmValue, setConfirmValue] = React.useState("");
  const [showDelete, setShowDelete] = React.useState(false);
  const isDeletingAccount =
    navigation.state !== "idle" && navigation.formData?.get("intent") === "delete-account";

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-3xl mx-auto space-y-8">
        {/* ヘッダー */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-1.5">
            <Cog6ToothIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            アカウント管理
          </h1>
          <Link to="/spaces" className="shrink-0 text-slate-400 hover:text-indigo-400 text-sm inline-flex items-center gap-1.5">
            <ArrowLeftIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            一覧
          </Link>
        </div>

        {/* プロフィール */}
        <section className="bg-slate-800 border border-slate-700 rounded-xl p-5 flex items-center gap-4">
          <Avatar src={user.profileImageUrl} className="w-16 h-16 rounded-full shrink-0" />
          <div className="min-w-0">
            <p className="font-bold text-lg truncate">{user.name}</p>
            <p className="text-sm text-slate-400 truncate">@{user.username}</p>
            <p className="text-xs text-slate-500 mt-1">登録日: {formatDate(user.createdAt as unknown as string)}</p>
          </div>
        </section>

        {/* スペース履歴 */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-1.5">
              <ClockIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
              スペース履歴
            </h2>
            <span className="text-xs text-slate-500">終了済み {endedSpaces.length} 件</span>
          </div>
          <p className="text-xs text-slate-500">
            終了したスペースの記録です。開催中のスペースは
            <Link to="/spaces" className="text-indigo-400 hover:underline mx-1">一覧</Link>
            から確認できます（現在 {activeSpaceCount} 件）。
          </p>
          {endedSpaces.length === 0 ? (
            <div className="bg-slate-800 border border-slate-700 rounded-xl p-8 text-center text-slate-400 text-sm">
              まだ終了したスペースはありません。
            </div>
          ) : (
            <ul className="space-y-3">
              {endedSpaces.map((s) => (
                <li
                  key={s.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-800 border border-slate-700 rounded-xl p-4"
                >
                  <div className="min-w-0">
                    <p className="font-semibold truncate">{s.name}</p>
                    <p className="text-xs text-slate-400 mt-1">
                      終了: {formatDate(s.endedAt as unknown as string)}
                      <span className="mx-2 text-slate-600">·</span>
                      <span className="inline-flex items-center gap-1.5">
                        <UsersIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                        {s.totalParticipants} 人
                      </span>
                      {!s.isListed && (
                        <span className="ml-2 text-slate-500 inline-flex items-center gap-1.5">
                          <LockClosedIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          非公開
                        </span>
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                    <Link
                      to={`/spaces/${s.id}`}
                      className="text-xs px-3 py-1.5 rounded-full border border-slate-700 bg-slate-900 hover:bg-slate-700 text-slate-300 transition-colors"
                    >
                      詳細
                    </Link>
                    <Form
                      method="post"
                      onSubmit={handleDeleteHistory}
                    >
                      <input type="hidden" name="intent" value="delete-space" />
                      <input type="hidden" name="spaceId" value={s.id} />
                      <button
                        type="submit"
                        className="text-xs font-bold px-3 py-1.5 rounded-full border border-rose-800 bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 transition-colors active:scale-[0.98] inline-flex items-center gap-1.5"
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

        {/* フォロー中 */}
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-300 inline-flex items-center gap-1.5">
            <UsersIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            フォロー中のアカウント
          </h2>

          {/* 𝕏 連携フォロー（件数サマリ） */}
          <div className="bg-slate-800 border border-slate-700 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-semibold text-sm">𝕏 でフォロー中（入室制御用に同期）</p>
              <p className="text-xs text-slate-400 mt-1">
                {xFollowingCount} 件
                <span className="mx-2 text-slate-600">·</span>
                最終同期: {user.followingUpdatedAt ? formatDate(user.followingUpdatedAt as unknown as string) : "未同期"}
              </p>
            </div>
            <Link
              to="/spaces"
              className="text-xs px-3 py-1.5 rounded-full border border-slate-700 bg-slate-900 hover:bg-slate-700 text-slate-300 transition-colors shrink-0 self-end sm:self-auto inline-flex items-center gap-1.5"
            >
              <ArrowPathIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              更新は一覧から
            </Link>
          </div>

          {/* ⭐ 通知フォロー（表示名・アイコンあり／解除可） */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-sm text-slate-400 inline-flex items-center gap-1.5 min-w-0">
                <StarIconSolid className="w-5 h-5 shrink-0" aria-hidden="true" />
                通知フォロー中（{notifyFollows.length}）
              </p>
              <Link to="/following" className="shrink-0 text-xs text-indigo-400 hover:underline inline-flex items-center gap-1.5">
                管理ページへ
                <ArrowRightIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              </Link>
            </div>
            {notifyFollows.length === 0 ? (
              <div className="bg-slate-800 border border-slate-700 rounded-xl p-6 text-center text-slate-400 text-sm">
                通知フォロー中のホストはいません。
              </div>
            ) : (
              <ul className="space-y-3">
                {notifyFollows.map((f) => (
                  <NotifyFollowCard key={f.id} follow={f} unfollowIntent="unfollow-notify" />
                ))}
              </ul>
            )}
          </div>
        </section>

        {/* サインアウト */}
        <section>
          <Form method="post" action="/auth/signout">
            <button
              type="submit"
              className="text-sm px-4 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors active:scale-[0.98] inline-flex items-center gap-1.5"
            >
              <ArrowRightStartOnRectangleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
              サインアウト
            </button>
          </Form>
        </section>

        {/* 危険な操作：アカウント削除 */}
        <section className="border border-rose-900/60 bg-rose-950/20 rounded-xl p-5 space-y-3">
          <h2 className="text-lg font-semibold text-rose-300 inline-flex items-center gap-1.5">
            <ExclamationTriangleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            アカウントの削除
          </h2>
          <p className="text-sm text-slate-400">
            アカウントを削除すると、<strong className="text-slate-200">あなたのスペース（開催中・終了済みすべて）</strong>、
            通知フォロー、プッシュ通知の購読情報が<strong className="text-rose-300">完全に削除</strong>されます。この操作は取り消せません。
            {activeSpaceCount > 0 && (
              <span className="block mt-1 text-rose-300">
                ※ 現在 {activeSpaceCount} 件の開催中スペースも削除されます。
              </span>
            )}
          </p>

          {!showDelete ? (
            <button
              type="button"
              onClick={() => setShowDelete(true)}
              className="text-sm font-bold px-4 py-2 rounded-full border border-rose-800 bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 transition-colors active:scale-[0.98]"
            >
              アカウントを削除する
            </button>
          ) : (
            <Form method="post" className="space-y-3">
              <input type="hidden" name="intent" value="delete-account" />
              <label className="block text-sm text-slate-300">
                確認のため、あなたのユーザー名 <code className="text-rose-300 font-bold">{user.username}</code> を入力してください：
              </label>
              <input
                type="text"
                name="confirmUsername"
                value={confirmValue}
                onChange={(e) => setConfirmValue(e.target.value)}
                autoComplete="off"
                placeholder={user.username}
                className="w-full bg-slate-900 border border-slate-600 rounded-lg px-4 py-2 text-sm"
              />
              {actionData && (actionData as any).error && (
                <p className="text-sm text-rose-400">{(actionData as any).error}</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={confirmValue.trim() !== user.username || isDeletingAccount}
                  className="text-sm font-bold px-4 py-2 rounded-full border border-rose-700 bg-rose-700 hover:bg-rose-600 disabled:opacity-50 disabled:cursor-not-allowed text-white transition-colors active:scale-[0.98]"
                >
                  {isDeletingAccount ? "削除中..." : "完全に削除する"}
                </button>
                <button
                  type="button"
                  onClick={() => { setShowDelete(false); setConfirmValue(""); }}
                  className="text-sm px-4 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
                >
                  キャンセル
                </button>
              </div>
            </Form>
          )}
        </section>
      </div>
    </div>
  );
}
