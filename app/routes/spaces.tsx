import * as React from "react";
import { data, redirect, useLoaderData, Link, useNavigation, Form, useFetcher, useSubmit, useSearchParams } from "react-router";
import {
  RectangleStackIcon,
  StarIcon,
  Cog6ToothIcon,
  ArrowPathIcon,
  ArrowRightEndOnRectangleIcon,
  PlusCircleIcon,
  GlobeAltIcon,
  LockClosedIcon,
  CheckIcon,
  Bars3Icon,
  BellSlashIcon,
  BellIcon,
  TrashIcon,
  ArrowRightIcon,
  MusicalNoteIcon,
  ArrowUpOnSquareIcon,
  EllipsisVerticalIcon,
  ArrowDownTrayIcon,
  PlusIcon,
  ExclamationTriangleIcon,
  ClockIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  UserGroupIcon,
} from "@heroicons/react/24/outline";
import { useAlert, useConfirm } from "~/components/alert";
import { LegalFooter } from "~/components/legal-document";
import { SuspendedNotice } from "~/components/suspended-notice";
import { getSuspensionByXId } from "~/utils/account.server";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { saveSubscription, deleteSubscriptionForActor, sendPushToHostFollowers } from "~/utils/push.server";
import { logOperation, logSystem } from "~/utils/log.server";
import { BGM_TRACK_OPTIONS, DEFAULT_BGM_TRACK, isBgmTrackId } from "~/components/space/audio";
import type { Route } from "./+types/spaces";
import { Avatar } from "~/components/avatar";
import { formatDuration } from "~/utils/message-format";
import { formatJst } from "~/utils/datetime";
import { recordSpaceListVisit, getSpaceListVisitStats } from "~/utils/visits.server";
import { redirectPathFromRequest } from "~/utils/routing";

// 公開スペース履歴の1ページあたり件数。履歴は増え続けるので必ずページングする
// （「すべて出す」= 全件が辿れること。1リクエストで全件返すことではない）。
const HISTORY_PAGE_SIZE = 24;

// 📥 画面表示用のデータ取得
export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");
  const xUser = session.get("xUser");

  // 🔒 一覧は X 認証必須（§6.2）。認証後は元の URL（履歴のページ送りを含む）へ戻す。
  //   ⚠️ この制限は一覧だけ。個別スペース（/spaces/:id）は未認証でも概要を返す仕様（§6.3）なので、
  //     そちらへは絶対に広げない（OGP クローラーと URL 共有が死ぬ）。
  const url = new URL(request.url);
  if (!xUser) {
    // ⚠️ 戻り先は必ず redirectPathFromRequest を通す。クライアント側遷移のローダーは
    //   `/spaces.data?_routes=...` という単一フェッチの内部 URL で呼ばれるため、request.url を
    //   そのまま使うと認証後に `/spaces.data` へ document 遷移し、生の turbo-stream が画面に出る。
    throw redirect(`/auth/twitter?redirectTo=${encodeURIComponent(redirectPathFromRequest(request))}`);
  }

  // ゲスト（ホスト登録していない X 認証済みユーザー）は user が null になるだけで、エラーにはしない
  let user = null;
  if (userId) {
    user = await db.user.findUnique({ where: { id: userId } });
  }

  // 🚫 凍結アカウントは一覧を出さずに凍結画面へ。ホスト登録していないゲストとして
  //   入り直されても弾けるよう、userId ではなく xId でも判定する（§3.7）。
  const suspension = (user?.suspendedAt ? user : null) ?? (await getSuspensionByXId(xUser?.xId));
  if (suspension?.suspendedAt) {
    return { suspended: true as const, suspendedReason: suspension.suspendedReason };
  }

  const historyPage = Math.max(parseInt(url.searchParams.get("hpage") || "0", 10) || 0, 0);

  // 👀 訪問カウンター（§6.2）。X 認証済み・凍結でない訪問者だけを記録する（凍結は上で return 済み）。
  //   ⚠️ 集計より先に記録する。こうすると「直近10分」に自分自身が含まれ、
  //     1人しか見ていないときに 0人 と表示される違和感が出ない。
  //   カウンターの失敗で一覧を落とさないよう、記録の例外はここで握りつぶす（集計側は null を返す）。
  if (xUser?.xId) {
    await recordSpaceListVisit(xUser.xId).catch((e) =>
      logSystem({ level: "warn", event: "space.list.visit.record.failed", error: e, request })
    );
  }

  const [visitStats, allSpaces, endedSpaces, historyTotal] = await Promise.all([
    getSpaceListVisitStats(),
    // 開催中のスペース（自分の非公開も含む。振り分けは表示側）。
    // ⚠️ include: { user: true } にすると User 行がまるごと（email 含む）クライアントへ渡るため、
    //   表示に使う列だけを select する。
    db.space.findMany({
      where: { endedAt: null },
      select: { id: true, name: true, userId: true, isListed: true, user: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
    // 📜 公開スペースの履歴（終了済み・公開のみ）。全期間ぶんをページングで辿れる。
    //   非公開（isListed: false）は履歴にも出さない（一覧に出さない設定の意味を終了後も守る）。
    db.space.findMany({
      where: { endedAt: { not: null }, isListed: true },
      select: {
        id: true,
        name: true,
        createdAt: true,
        endedAt: true,
        totalParticipants: true,
        user: { select: { name: true, profileImageUrl: true } },
      },
      orderBy: { endedAt: "desc" },
      skip: historyPage * HISTORY_PAGE_SIZE,
      take: HISTORY_PAGE_SIZE,
    }),
    db.space.count({ where: { endedAt: { not: null }, isListed: true } }),
  ]);

  // 配信時間は「作成〜終了」。クライアントで引き算させず、ここで確定値にしておく。
  const spaceHistory = endedSpaces.map((s) => ({
    id: s.id,
    name: s.name,
    hostName: s.user.name,
    hostProfileImageUrl: s.user.profileImageUrl,
    endedAt: s.endedAt,
    durationSec: s.endedAt ? Math.max(0, Math.floor((s.endedAt.getTime() - s.createdAt.getTime()) / 1000)) : 0,
    totalParticipants: s.totalParticipants,
  }));

  return {
    suspended: false as const,
    suspendedReason: null,
    user,
    visitStats,
    allSpaces,
    spaceHistory,
    historyTotal,
    historyPage,
    historyPageSize: HISTORY_PAGE_SIZE,
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? "",
    hasXUser: true,
  };
}

// 📤 action は変更なし（そのまま利用可能）
export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");
  const xUser = session.get("xUser");

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  // 🔔 通知購読はゲストも可。購読者のX ID を紐付けて保存（フォロー中ホストの通知宛先に使う）。
  if (intent === "subscribe-push") {
    try {
      const sub = JSON.parse(formData.get("subscription") as string);
      await saveSubscription(sub, { userId: userId ?? null, xId: xUser?.xId ?? null });
    } catch {
      return data({ error: "購読情報が不正です" }, { status: 400 });
    }
    await logOperation({ request, action: "push.subscribe", outcome: "success" });
    return data({ ok: true });
  }
  if (intent === "unsubscribe-push") {
    const endpoint = formData.get("endpoint") as string;
    // 本人（セッションの xId 一致）またはゲスト購読のみ解除可。他人の購読は解除しない。
    if (endpoint) await deleteSubscriptionForActor(endpoint, xUser?.xId ?? null);
    await logOperation({ request, action: "push.unsubscribe", outcome: "success" });
    return data({ ok: true });
  }

  if (!userId) {
    await logOperation({ request, action: "space.action", outcome: "denied" });
    return redirect("/signup");
  }

  // 🚫 凍結中はスペースの作成・削除・フォロー同期を一切受け付けない（§3.7）。
  //   画面側でもガードしているが、直接 POST された場合に備えてここでも止める。
  const suspension = await getSuspensionByXId(xUser?.xId);
  if (suspension?.suspendedAt) {
    await logOperation({ request, action: "space.action", outcome: "denied", message: "account_suspended" });
    return data({ error: "アカウントが凍結されているため、この操作は実行できません。" }, { status: 403 });
  }

  if (intent === "sync-following") {
    const xUser = session.get("xUser");
    const accessToken = session.get("accessToken");
    if (!xUser || !accessToken) return data({ error: "認証切れです" }, { status: 401 });

    try {
      const response = await fetch(`https://api.twitter.com/2/users/${xUser.xId}/following?max_results=1000`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      // ⚠️ .ok を必ず確認する。429/401 等でも 200 でないだけで data は undefined になり、
      //   下の deleteMany→createMany が「0件で同期成功」＝フォロー一覧を全消去してしまうため、
      //   API 失敗時は破壊的処理を行わずエラーを返す（本当に0フォローのときは 200 で data 無し）。
      if (!response.ok) {
        logSystem({ level: "warn", event: "space.follow-sync.failed", request, detail: { status: response.status } });
        return data({ error: "フォロー一覧の取得に失敗しました。時間をおいて再度お試しください。" }, { status: 502 });
      }
      const resData = await response.json();
      const followingXIds: string[] = resData.data?.map((u: any) => u.id) || [];

      await db.$transaction([
        db.xFollowing.deleteMany({ where: { hostXId: xUser.xId } }),
        db.xFollowing.createMany({
          data: followingXIds.map((targetId) => ({ hostXId: xUser.xId, targetXId: targetId })),
          skipDuplicates: true,
        }),
        db.user.update({ where: { id: userId }, data: { followingUpdatedAt: new Date() } }),
      ]);
      await logOperation({ request, action: "space.follow-sync", outcome: "success", detail: { count: followingXIds.length } });
      return data({ success: true, count: followingXIds.length }, { headers: { "Set-Cookie": await commitSession(session) } });
    } catch (error) {
      logSystem({ level: "error", event: "space.follow-sync.error", error, request });
      return data({ error: "同期失敗" }, { status: 500 });
    }
  }

  if (intent === "create") {
    const name = formData.get("name") as string;
    if (!name || name.trim() === "") return data({ error: "名前を入力してください" }, { status: 400 });
    // 公開/非公開の選択。非公開(false)は公開一覧に出ない（URL直リンクでは入室可）。
    const isListed = formData.get("isListed") !== "false";
    // 🎵 開始時のBGM。必ずどれかの曲を選ぶ（作成直後から自動再生。誰かが話し始めると自動 OFF）。
    const bgmChoice = formData.get("bgm");
    const bgm = isBgmTrackId(bgmChoice) ? bgmChoice : DEFAULT_BGM_TRACK;
    const space = await db.space.create({
      data: { name: name.trim(), userId: userId, isListed, bgmStartedAt: new Date(), bgmTrack: bgm },
    });
    // 公開スペースなら、このホストを通知フォローしている人にだけプッシュ通知（作成者本人は除外）。
    if (isListed && xUser?.xId) {
      try {
        await sendPushToHostFollowers(
          xUser.xId,
          {
            title: "🪐 新しい公開スペース",
            body: `${xUser.name || "@" + xUser.username} さんがスペースを開始しました：${name.trim()}`,
            url: `/spaces/${space.id}`,
            tag: `space-${space.id}`,
          },
          { excludeXId: xUser.xId }
        );
      } catch (e) {
        console.error("[push] 通知送信でエラー", e);
      }
    }
    await logOperation({
      request,
      action: "space.create",
      outcome: "success",
      target: { type: "space", id: space.id, name: space.name },
      detail: { isListed },
    });
    return null;
  }

  if (intent === "delete") {
    const spaceId = formData.get("spaceId") as string;
    await db.space.deleteMany({ where: { id: spaceId, userId: userId } });
    await logOperation({
      request,
      action: "space.delete",
      outcome: "success",
      target: { type: "space", id: spaceId },
    });
    return null;
  }

  return null;
}

export default function SpacesIndex({ actionData }: Route.ComponentProps) {
  const loaderData = useLoaderData<typeof loader>();
  if (loaderData.suspended) return <SuspendedNotice reason={loaderData.suspendedReason} />;
  return <SpacesList actionData={actionData} />;
}

// 一覧本体。凍結判定は親で済ませているので、ここでは通常表示だけを担う
// （分岐を親に置くことで、凍結時にフック数が変わる問題を避ける）。
function SpacesList({ actionData }: { actionData: Route.ComponentProps["actionData"] }) {
  const loaderData = useLoaderData<typeof loader>();
  const { user, visitStats, allSpaces, spaceHistory, historyTotal, historyPage, historyPageSize, vapidPublicKey, hasXUser } =
    loaderData.suspended
      ? {
          user: null,
          visitStats: null,
          allSpaces: [],
          spaceHistory: [],
          historyTotal: 0,
          historyPage: 0,
          historyPageSize: HISTORY_PAGE_SIZE,
          vapidPublicKey: "",
          hasXUser: false,
        }
      : loaderData;
  const navigation = useNavigation();
  const submit = useSubmit();
  const showAlert = useAlert();

  // フィルタリング
  // 自分のスペースは全て表示（プライベートなものも作成者には見えるようにするため）
  const mySpaces = user ? allSpaces.filter((s) => s.userId === user.id) : [];
  
  // 公開スペース一覧は isListed が true かつ、自分以外のスペースのみを表示
  const otherSpaces = allSpaces.filter((s) => 
    s.isListed === true && (user ? s.userId !== user.id : true)
  );

  const isSyncing = navigation.formData?.get("intent") === "sync-following";

  // 𝕏フォロー更新の結果はメニューが閉じた後に返ってくるため、アラートで通知する
  // （画面上に常設の表示場所がなく、無反応に見えてしまうのを防ぐ）。
  const wasSyncingRef = React.useRef(false);
  React.useEffect(() => {
    if (isSyncing) {
      wasSyncingRef.current = true;
    } else if (navigation.state === "idle" && wasSyncingRef.current) {
      wasSyncingRef.current = false;
      const result = actionData as { error?: string; success?: boolean; count?: number } | undefined;
      if (result?.error) {
        showAlert(result.error, { variant: "error" });
      } else if (result?.success) {
        showAlert(`𝕏のフォロー一覧を更新しました（${result.count}件）。`, { variant: "success" });
      }
    }
  }, [isSyncing, navigation.state, actionData, showAlert]);

  // 作成が成功して idle に戻ったらフォーム（スペース名・公開設定）をリセットする。
  // <Form> は送信後に自動リセットしないため。エラー時（actionData.error）はリセットしない。
  const createFormRef = React.useRef<HTMLFormElement>(null);
  const wasCreatingRef = React.useRef(false);
  React.useEffect(() => {
    if (navigation.state === "submitting" && navigation.formData?.get("intent") === "create") {
      wasCreatingRef.current = true;
    } else if (navigation.state === "idle" && wasCreatingRef.current) {
      wasCreatingRef.current = false;
      if (!actionData || !(actionData as any).error) createFormRef.current?.reset();
    }
  }, [navigation.state, navigation.formData, actionData]);

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-4xl mx-auto space-y-8">
        
        {/* ヘッダー・プロフィール（ログイン中のみ表示） */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-slate-700 pb-5 gap-4">
          <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-1.5"><RectangleStackIcon className="w-5 h-5 shrink-0" aria-hidden="true" />スペース一覧</h1>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {/* 補助操作はメニューに集約 */}
            <HeaderMenu>
              <PushToggleButton vapidPublicKey={vapidPublicKey} />
              <PwaInstallButton />
              {hasXUser && (
                <Link
                  to="/following"
                  className="flex items-center gap-2 text-xs px-3 py-2 rounded-full border transition-all active:scale-[0.98] bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700"
                >
                  <StarIcon className="w-4 h-4 shrink-0" aria-hidden="true" />フォロー中
                </Link>
              )}
              {user && (
                <Link
                  to="/account"
                  className="flex items-center gap-2 text-xs px-3 py-2 rounded-full border transition-all active:scale-[0.98] bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700"
                >
                  <Cog6ToothIcon className="w-4 h-4 shrink-0" aria-hidden="true" />アカウント管理
                </Link>
              )}
              {user && (
                // ⚠️ <Form> のデフォルト送信は使わない。クリックがメニューコンテナへバブルして
                //   setOpen(false) → フォームごとアンマウントされ、切断済みフォームの送信は
                //   ブラウザ仕様で中止されて POST が一度も飛ばない。ハンドラ内で同期的に submit する。
                <button
                  type="button"
                  onClick={() => submit({ intent: "sync-following" }, { method: "post" })}
                  disabled={isSyncing}
                  className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-xs text-slate-300 px-3 py-2 rounded-full border border-slate-700 transition-all active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed"
                >
                  {isSyncing ? (
                    <>
                      <span className="animate-spin inline-block w-3 h-3 border-2 border-slate-400 border-t-transparent rounded-full"></span>
                      𝕏同期中...
                    </>
                  ) : (
                    <><ArrowPathIcon className="w-4 h-4 shrink-0" aria-hidden="true" />𝕏フォロー更新</>
                  )}
                </button>
              )}
            </HeaderMenu>

            {/* 右端はアイデンティティ（プロフィール or サインイン）のみ */}
            {user ? (
              <div className="flex items-center gap-3 min-w-0 bg-slate-800 px-4 py-2 rounded-full border border-slate-700">
                <Avatar src={user.profileImageUrl} className="w-8 h-8 rounded-full shrink-0" />
                <span className="text-sm font-medium truncate">{user.name}</span>
              </div>
            ) : (
              <Link
                to="/auth/twitter?redirectTo=/spaces"
                className="flex items-center gap-2 text-xs px-4 py-2 rounded-full border transition-all active:scale-[0.98] bg-indigo-600 hover:bg-indigo-500 text-white border-indigo-500"
              >
                <ArrowRightEndOnRectangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" />ホストとしてサインイン
              </Link>
            )}
          </div>
        </div>

        {/* 👀 訪問者カウンター（認証済みのみ・人数は重複排除済み）。取得に失敗したときは出さない。 */}
        {visitStats && <VisitCounters stats={visitStats} />}

        {/* フォーム：ログイン中のみ表示 */}
        {user && (
          <div className="bg-slate-800 p-6 rounded-xl border border-slate-700 space-y-4">
            <h2 className="text-lg font-semibold text-indigo-400 inline-flex items-center gap-1.5"><PlusCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />新しいスペースを作成</h2>
            <Form method="post" ref={createFormRef} className="flex flex-col gap-3">
              <input type="hidden" name="intent" value="create" />
              <div className="flex flex-col sm:flex-row gap-3">
              <input type="text" name="name" required placeholder="スペース名" className="flex-1 bg-slate-900 border border-slate-600 rounded-lg px-4 py-2 text-sm" />
              {/* 公開/非公開のセグメント型トグル（ラジオ＋peer、JSなし） */}
              <div className="flex items-center gap-1 bg-slate-900 border border-slate-600 rounded-lg p-1 w-full sm:w-auto" role="radiogroup" aria-label="公開設定">
                <label className="flex-1 sm:flex-none">
                  <input type="radio" name="isListed" value="true" defaultChecked className="peer sr-only" />
                  <span className="flex items-center justify-center gap-1.5 w-full text-center cursor-pointer select-none rounded-md px-4 py-1.5 text-sm text-slate-400 transition-colors hover:text-slate-200 peer-checked:bg-indigo-600 peer-checked:text-white peer-checked:font-semibold peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400"><GlobeAltIcon className="w-5 h-5 shrink-0" aria-hidden="true" />公開</span>
                </label>
                <label className="flex-1 sm:flex-none">
                  <input type="radio" name="isListed" value="false" className="peer sr-only" />
                  <span className="flex items-center justify-center gap-1.5 w-full text-center cursor-pointer select-none rounded-md px-4 py-1.5 text-sm text-slate-400 transition-colors hover:text-slate-200 peer-checked:bg-slate-600 peer-checked:text-white peer-checked:font-semibold peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400"><LockClosedIcon className="w-5 h-5 shrink-0" aria-hidden="true" />非公開</span>
                </label>
              </div>
              <button type="submit" className="w-full sm:w-auto bg-indigo-600 hover:bg-indigo-500 transition-colors px-5 py-2 rounded-lg text-sm whitespace-nowrap">作成する</button>
              </div>

              {/* 🎵 開始時のBGM（セグメント型ラジオ）。作成直後から選んだ曲が自動で流れる。 */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-slate-400 shrink-0">
                  <MusicalNoteIcon className="w-4 h-4 shrink-0" aria-hidden="true" />開始時のBGM
                </span>
                <div className="flex items-center gap-1 bg-slate-900 border border-slate-600 rounded-lg p-1 w-full sm:w-auto" role="radiogroup" aria-label="開始時のBGM">
                  {BGM_TRACK_OPTIONS.map((o, i) => (
                    <label key={o.id} className="flex-1 sm:flex-none">
                      <input type="radio" name="bgm" value={o.id} defaultChecked={i === 0} className="peer sr-only" />
                      <span className="flex items-center justify-center w-full text-center cursor-pointer select-none rounded-md px-3 py-1.5 text-xs text-slate-400 transition-colors hover:text-slate-200 peer-checked:bg-indigo-600 peer-checked:text-white peer-checked:font-semibold peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400">{o.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </Form>
          </div>
        )}

        {/* リスト表示 */}
        <div className="space-y-8">
          {user && (
            <section>
              <h2 className="text-lg font-semibold text-slate-300 mb-4">自分のスペース</h2>
              {mySpaces.length > 0 ? <SpaceGrid spaces={mySpaces} isOwner={true} /> : <p className="text-slate-500 text-sm">作成したスペースはありません。</p>}
            </section>
          )}

          <section>
            <h2 className="text-lg font-semibold text-slate-300 mb-4">公開中のスペース</h2>
            {otherSpaces.length > 0 ? (
              <SpaceGrid spaces={otherSpaces} isOwner={false} />
            ) : (
              <p className="text-slate-500 text-sm">現在公開中のスペースはありません。</p>
            )}
          </section>

          {/* 📜 公開スペースの履歴（終了済み）。全期間ぶんをページングで辿れる。
              非公開スペースは終了後も履歴に出さない。 */}
          <section>
            <h2 className="text-lg font-semibold text-slate-300 mb-4 inline-flex items-center gap-2">
              <ClockIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
              公開スペースの履歴
              {historyTotal > 0 && (
                <span className="text-xs font-normal text-slate-500">全 {historyTotal.toLocaleString()} 件</span>
              )}
            </h2>
            {spaceHistory.length > 0 ? (
              <div className="space-y-4">
                <SpaceHistoryGrid spaces={spaceHistory} />
                <HistoryPager page={historyPage} pageSize={historyPageSize} total={historyTotal} />
              </div>
            ) : (
              <p className="text-slate-500 text-sm">
                {historyPage > 0 ? (
                  <>このページには履歴がありません。<Link to="/spaces" className="text-indigo-400 hover:text-indigo-300 underline">最初のページへ戻る</Link></>
                ) : (
                  "終了した公開スペースはまだありません。"
                )}
              </p>
            )}
          </section>
        </div>

        {/* ゲストは「利用をもって同意」となるため、一覧からも規約へ到達できるようにする */}
        <LegalFooter className="pt-4 border-t border-slate-800" />
      </div>
    </div>
  );
}

// 📲 インストール手順の案内先。ブラウザにインストール用の API が無い環境で出す。
//  - iOS/iPadOS: beforeinstallprompt が存在しないため、Safari の共有メニューから追加してもらう。
//    （iOS は「ホーム画面に追加」した PWA でないとプッシュ通知も受け取れないので、通知の入口でもある）
//  - Android/PC: 通常は beforeinstallprompt が飛んでくるので手順は出ないが、条件を満たさない
//    （既に一度断った・アプリ内ブラウザ等）ときの逃げ道として残す。
type InstallPlatform = "ios" | "android" | "desktop";
function detectInstallPlatform(): InstallPlatform {
  const ua = navigator.userAgent;
  // iPadOS はデスクトップ表記で来るのでタッチの有無で見分ける。
  if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "desktop";
}

// X や LINE のアプリ内ブラウザ（WebView）はホーム画面に追加できない。X から辿って来る導線が
// 主なので、気づけるように案内へ一行出す。
function isInAppBrowser(): boolean {
  return /Line\/|FBAN|FBAV|Instagram|Twitter/i.test(navigator.userAgent);
}

const INSTALL_STEPS: Record<InstallPlatform, { title: string; steps: Array<{ icon: React.ComponentType<{ className?: string }>; text: string }>; note?: string }> = {
  ios: {
    title: "iPhone / iPad（Safari）",
    steps: [
      { icon: ArrowUpOnSquareIcon, text: "画面下（iPad は右上）のツールバーにある共有ボタンをタップ" },
      { icon: PlusIcon, text: "メニューを下にスクロールして「ホーム画面に追加」をタップ" },
      { icon: CheckIcon, text: "右上の「追加」をタップ" },
    ],
    note: "Safari で開いている必要があります。ホーム画面に追加したアイコンから開くと、プッシュ通知も受け取れるようになります。",
  },
  android: {
    title: "Android（Chrome）",
    steps: [
      { icon: EllipsisVerticalIcon, text: "右上の ⋮ メニューをタップ" },
      { icon: ArrowDownTrayIcon, text: "「アプリをインストール」または「ホーム画面に追加」をタップ" },
      { icon: CheckIcon, text: "確認画面で「インストール」をタップ" },
    ],
  },
  desktop: {
    title: "PC（Chrome / Edge）",
    steps: [
      { icon: ArrowDownTrayIcon, text: "アドレスバー右端のインストールアイコンをクリック" },
      { icon: CheckIcon, text: "「インストール」をクリック" },
    ],
    note: "Mac の Safari は「ファイル」→「Dock に追加」から追加できます。",
  },
};

// 手順の中身。表示は共通のアラートモーダル（AlertProvider＝root 側で描画）に任せる。
// ⚠️ このボタンはヘッダーのドロップダウンメニューの中にあり、メニューは中身をクリックすると
//    閉じる＝ボタン自身がアンマウントされる。自前のモーダルをこのコンポーネントに持たせると
//    開いた瞬間に道連れで消えるため、必ず root 側で描画されるアラートを使う。
function InstallGuideBody({ platform, inApp }: { platform: InstallPlatform; inApp: boolean }) {
  const g = INSTALL_STEPS[platform];
  return (
    <div className="text-left whitespace-normal">
      <p className="text-[11px] text-slate-400 mb-4">ホーム画面から起動できるようになります（{g.title}）。</p>

      {inApp && (
        <div className="flex items-start gap-2 bg-amber-950/40 border border-amber-800/60 text-amber-200 text-[11px] rounded-lg px-3 py-2 mb-4">
          <ExclamationTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>アプリ内ブラウザで開いているため追加できません。メニューから <strong>Safari / Chrome で開く</strong> を選んでから、もう一度お試しください。</span>
        </div>
      )}

      <ol className="space-y-3">
        {g.steps.map((s, i) => (
          <li key={i} className="flex items-start gap-3">
            <span className="shrink-0 w-6 h-6 rounded-full bg-indigo-600 text-white text-[11px] font-bold flex items-center justify-center">{i + 1}</span>
            <span className="flex items-center gap-2 min-w-0 text-xs text-slate-200 leading-relaxed">
              <s.icon className="w-5 h-5 shrink-0 text-indigo-300" aria-hidden="true" />
              <span className="min-w-0">{s.text}</span>
            </span>
          </li>
        ))}
      </ol>

      {g.note && <p className="text-[11px] text-slate-400 mt-4 pt-3 border-t border-slate-700">{g.note}</p>}
    </div>
  );
}

// カード表示用（削除ボタンの条件分岐を追加）
// PWA インストール/アンインストールボタン。
// インストールは beforeinstallprompt（＝ブラウザ標準のインストール画面）を使って実行。
// それが使えない環境（iOS など）では手順を案内する。アンインストールは Web API が無いため
// （プログラムから削除は不可）、OS/ブラウザごとの削除手順を案内する。
function PwaInstallButton() {
  const showAlert = useAlert();
  const [deferred, setDeferred] = React.useState<any>(null);
  const [installed, setInstalled] = React.useState(false);

  React.useEffect(() => {
    const standalone =
      window.matchMedia?.("(display-mode: standalone)").matches || (navigator as any).standalone === true;
    if (standalone) setInstalled(true);
    (navigator as any).getInstalledRelatedApps?.()
      .then((apps: any[]) => { if (apps && apps.length > 0) setInstalled(true); })
      .catch(() => {});

    const onBeforeInstall = (e: any) => { e.preventDefault(); setDeferred(e); };
    const onInstalled = () => { setInstalled(true); setDeferred(null); };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const handleInstall = async () => {
    // ブラウザ標準のインストール画面が使えるならそれを出す（Android Chrome / PC Chrome・Edge）。
    if (deferred) {
      deferred.prompt();
      try { await deferred.userChoice; } catch { /* ユーザーがキャンセル */ }
      setDeferred(null);
      return;
    }
    // 使えない環境（iOS Safari など）は手順を案内する。
    showAlert(<InstallGuideBody platform={detectInstallPlatform()} inApp={isInAppBrowser()} />, {
      title: "アプリのインストール",
      variant: "info",
      confirmLabel: "閉じる",
    });
  };

  const handleUninstallGuide = () => {
    showAlert(
      "アンインストールはブラウザ / OS の機能で行います:\n\n" +
      "・PC (Chrome / Edge): アプリ画面右上の … メニュー →「アンインストール」\n" +
      "・Android: ホーム画面のアイコンを長押し →「アンインストール」\n" +
      "・iOS/iPadOS: ホーム画面のアイコンを長押し →「Appを削除」",
      { title: "アプリの削除方法", variant: "info" }
    );
  };

  const base =
    "flex items-center gap-2 text-xs px-3 py-2 rounded-full border transition-all active:scale-[0.98] cursor-pointer";

  if (installed) {
    return (
      <button type="button" onClick={handleUninstallGuide} title="インストール済み"
        className={`${base} bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700`}>
        <CheckIcon className="w-4 h-4 shrink-0" aria-hidden="true" />インストール済み（削除方法）
      </button>
    );
  }
  return (
    <button type="button" onClick={handleInstall}
      className={`${base} bg-indigo-600 hover:bg-indigo-500 text-white border-indigo-500`}>
      <img src="/favicon.svg" alt="" className="w-4 h-4" />
      <span>アプリをインストール</span>
    </button>
  );
}

// ヘッダーの補助操作をまとめるドロップダウンメニュー。外側クリック / Esc で閉じる。
function HeaderMenu({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 text-xs px-3 py-2 rounded-full border bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700 transition-all active:scale-[0.98]"
      >
        <Bars3Icon className="w-4 h-4 shrink-0" aria-hidden="true" /> メニュー
      </button>
      {open && (
        <div
          role="menu"
          onClick={() => setOpen(false)}
          className="absolute left-0 sm:left-auto sm:right-0 mt-2 z-50 w-60 max-w-[calc(100vw-1.5rem)] bg-slate-800 border border-slate-700 rounded-xl shadow-xl shadow-black/40 p-2 flex flex-col gap-1.5 *:w-full [&_button]:w-full [&_a]:w-full [&_button]:justify-start [&_a]:justify-start"
        >
          {children}
        </div>
      )}
    </div>
  );
}

// VAPID公開鍵(base64url) を pushManager.subscribe 用の Uint8Array に変換
function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

// 同じ endpoint をこのページセッション中に何度も再登録しないための控え。
const _pushResynced = new Set<string>();

// 🔔 プッシュ通知の購読/解除ボタン。公開スペース作成時の通知を受け取れるようにする。
function PushToggleButton({ vapidPublicKey }: { vapidPublicKey: string }) {
  const fetcher = useFetcher();
  const showAlert = useAlert();
  const [supported, setSupported] = React.useState(true);
  const [subscribed, setSubscribed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const submitRef = React.useRef(fetcher.submit);
  submitRef.current = fetcher.submit;

  React.useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      setSupported(false);
      return;
    }
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => {
        setSubscribed(!!sub);
        // 🔁 端末に購読が残っていたらサーバへ登録し直す（endpoint をキーにした upsert なので
        // 何度呼んでも安全）。これが無いと「ボタンは購読済みなのに通知が来ない」状態になる:
        //  ① ブラウザが endpoint を作り直したとき（PWA の再インストール・サイトデータ削除・
        //     プッシュサービス側の更新など）。端末は新しい endpoint を持つのにサーバは古いものを
        //     持ち続け、送信は 404/410 で捨てられる（＝行が消えて宛先ゼロになる）。
        //  ② サインイン前（ゲスト）に購読したとき。行の xId が null のままなので、
        //     フォロー中ホストの通知（xId で宛先を引く）に一件も当たらない。
        if (sub && !_pushResynced.has(sub.endpoint)) {
          _pushResynced.add(sub.endpoint);
          submitRef.current({ intent: "subscribe-push", subscription: JSON.stringify(sub) }, { method: "post" });
        }
      })
      .catch(() => {});
  }, []);

  const enable = async () => {
    if (!vapidPublicKey) { showAlert("通知機能が未設定です（VAPID鍵がありません）。", { variant: "error" }); return; }
    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { showAlert("通知が許可されませんでした。ブラウザ設定から許可してください。", { variant: "error" }); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
      fetcher.submit({ intent: "subscribe-push", subscription: JSON.stringify(sub) }, { method: "post" });
      setSubscribed(true);
    } catch (e) {
      console.error(e);
      showAlert("通知の有効化に失敗しました。", { variant: "error" });
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        fetcher.submit({ intent: "unsubscribe-push", endpoint: sub.endpoint }, { method: "post" });
        await sub.unsubscribe();
      }
      setSubscribed(false);
    } catch (e) {
      console.error(e);
    } finally {
      setBusy(false);
    }
  };

  if (!supported) return null;

  const base =
    "flex items-center gap-2 text-xs px-3 py-2 rounded-full border transition-all active:scale-[0.98] cursor-pointer disabled:opacity-60";
  return subscribed ? (
    <button type="button" onClick={disable} disabled={busy} title="通知を解除"
      className={`${base} bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700`}>
      <BellSlashIcon className="w-4 h-4 shrink-0" aria-hidden="true" />通知オフ
    </button>
  ) : (
    <button type="button" onClick={enable} disabled={busy} title="公開スペース作成時に通知を受け取る"
      className={`${base} bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700`}>
      <BellIcon className="w-4 h-4 shrink-0" aria-hidden="true" />通知オン
    </button>
  );
}

// 👀 訪問者カウンター。数えているのは「𝕏 認証済みの訪問者の人数（重複排除済み）」で、
//    表示は loader が返した時点のスナップショット（ページを開き直すと更新される）。
function VisitCounters({
  stats,
}: {
  stats: { recent: number; today: number; day: string; windowMinutes: number };
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
      <span
        className="inline-flex items-center gap-2 text-xs px-3 py-1.5 rounded-full border border-emerald-800 bg-emerald-950/40 text-emerald-300"
        title={`直近${stats.windowMinutes}分間にスペース一覧を開いた人数（同じ人は1人として数えます）`}
      >
        {/* 「いま見られている」感を出す点滅ドット。数値自体はリアルタイム更新ではない。 */}
        <span className="relative flex w-2 h-2 shrink-0">
          <span className="animate-ping absolute inline-flex w-full h-full rounded-full bg-emerald-400 opacity-75" />
          <span className="relative inline-flex w-2 h-2 rounded-full bg-emerald-400" />
        </span>
        直近{stats.windowMinutes}分の訪問者
        <strong className="tabular-nums text-sm">{stats.recent.toLocaleString()}</strong>人
      </span>
      <span
        className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full border border-slate-700 bg-slate-800 text-slate-300"
        title="今日（日本時間）スペース一覧を開いた人数（同じ人は1人として数えます）"
      >
        <UserGroupIcon className="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true" />
        今日の訪問者
        <strong className="tabular-nums text-sm text-slate-100">{stats.today.toLocaleString()}</strong>人
        <span className="text-slate-500">({stats.day})</span>
      </span>
    </div>
  );
}

// 📜 公開スペースの履歴カード。終了済みなので入室導線は出さず、「記録を見る」で
//    終了ステータス画面（配信時間・合計参加人数・終了時刻）へ送る。
type SpaceHistoryItem = {
  id: string;
  name: string;
  hostName: string;
  hostProfileImageUrl: string;
  endedAt: Date | string | null;
  durationSec: number;
  totalParticipants: number;
};

function SpaceHistoryGrid({ spaces }: { spaces: SpaceHistoryItem[] }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      {spaces.map((space) => (
        <div key={space.id} className="bg-slate-800/60 p-5 rounded-xl border border-slate-700/80">
          <div className="flex justify-between items-start gap-2">
            <h3 className="font-bold text-base text-slate-200 min-w-0 wrap-break-word">{space.name}</h3>
            <span className="shrink-0 text-[11px] font-bold px-2 py-0.5 rounded-full border border-slate-600 bg-slate-700/40 text-slate-400">
              終了
            </span>
          </div>
          <div className="flex items-center gap-2 mt-2 min-w-0">
            <Avatar src={space.hostProfileImageUrl} className="w-5 h-5 rounded-full shrink-0" />
            <span className="text-xs text-slate-500 truncate">Host: {space.hostName}</span>
          </div>
          <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
            <div className="bg-slate-900/60 rounded-lg py-2">
              <dt className="text-[10px] text-slate-500">配信時間</dt>
              <dd className="text-sm font-bold text-slate-200 tabular-nums">{formatDuration(space.durationSec)}</dd>
            </div>
            <div className="bg-slate-900/60 rounded-lg py-2">
              <dt className="text-[10px] text-slate-500">参加人数</dt>
              <dd className="text-sm font-bold text-slate-200 tabular-nums">{space.totalParticipants}</dd>
            </div>
            <div className="bg-slate-900/60 rounded-lg py-2">
              <dt className="text-[10px] text-slate-500">終了</dt>
              <dd className="text-[11px] font-semibold text-slate-300 tabular-nums">{formatJst(space.endedAt)}</dd>
            </div>
          </dl>
          <div className="mt-4 flex justify-end">
            <Link
              to={`/spaces/${space.id}`}
              className="inline-flex items-center gap-1 border border-slate-600 bg-slate-900 hover:bg-slate-700 text-slate-300 px-4 py-2 rounded-lg text-xs transition-colors"
            >
              記録を見る<ArrowRightIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
            </Link>
          </div>
        </div>
      ))}
    </div>
  );
}

// 履歴のページ送り。他のクエリ（将来の絞り込み等）は保ったまま hpage だけ差し替える。
function HistoryPager({ page, pageSize, total }: { page: number; pageSize: number; total: number }) {
  const [params] = useSearchParams();
  const totalPages = Math.max(Math.ceil(total / pageSize), 1);
  if (totalPages <= 1) return null;

  const linkTo = (target: number) => {
    const next = new URLSearchParams(params);
    if (target <= 0) next.delete("hpage");
    else next.set("hpage", String(target));
    const qs = next.toString();
    return qs ? `/spaces?${qs}` : "/spaces";
  };
  const cls = "inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border text-xs transition-colors";

  return (
    <div className="flex items-center justify-center gap-3 text-slate-400">
      {page > 0 ? (
        <Link to={linkTo(page - 1)} className={`${cls} border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300`}>
          <ChevronLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />前
        </Link>
      ) : (
        <span className={`${cls} border-slate-800 text-slate-600`}>
          <ChevronLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />前
        </span>
      )}
      <span className="text-xs tabular-nums">
        {page + 1} / {totalPages}
      </span>
      {page + 1 < totalPages ? (
        <Link to={linkTo(page + 1)} className={`${cls} border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300`}>
          次<ChevronRightIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
        </Link>
      ) : (
        <span className={`${cls} border-slate-800 text-slate-600`}>
          次<ChevronRightIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
        </span>
      )}
    </div>
  );
}

function SpaceGrid({ spaces, isOwner }: { spaces: any[], isOwner: boolean }) {
  const submit = useSubmit();
  const confirmDialog = useConfirm();
  const handleDelete = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog("このスペースを削除しますか？", { title: "スペースの削除", variant: "error", confirmLabel: "削除する" })) {
      submit(form);
    }
  };
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      {spaces.map((space) => (
        <div key={space.id} className="bg-slate-800 p-5 rounded-xl border border-slate-700">
          <div className="flex justify-between items-start gap-2">
            <h3 className="font-bold text-lg min-w-0 wrap-break-word">{space.name}</h3>
            {isOwner && (
              <Form method="post" onSubmit={handleDelete} className="shrink-0">
                <input type="hidden" name="intent" value="delete" />
                <input type="hidden" name="spaceId" value={space.id} />
                <button type="submit" className="text-red-400 hover:text-red-300"><TrashIcon className="w-5 h-5 shrink-0" aria-hidden="true" /></button>
              </Form>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-2 truncate">Host: {space.user.name}</p>
          <div className="mt-4 flex justify-end">
            <Link to={`/spaces/${space.id}`} className="inline-flex items-center gap-1 bg-indigo-600 px-4 py-2 rounded-lg text-xs">中に入る<ArrowRightIcon className="w-4 h-4 shrink-0" aria-hidden="true" /></Link>
          </div>
        </div>
      ))}
    </div>
  );
}