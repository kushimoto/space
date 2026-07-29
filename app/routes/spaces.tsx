import * as React from "react";
import { data, redirect, useLoaderData, Link, useNavigation, Form, useFetcher, useSubmit } from "react-router";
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

// 📥 画面表示用のデータ取得
export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");

  // ゲストの場合も user は null になるだけで、エラーにはしない
  let user = null;
  if (userId) {
    user = await db.user.findUnique({ where: { id: userId } });
  }

  // 🚫 凍結アカウントは一覧を出さずに凍結画面へ。ホスト登録していないゲストとして
  //   入り直されても弾けるよう、userId ではなく xId でも判定する（§3.7）。
  const xUser = session.get("xUser");
  const suspension = (user?.suspendedAt ? user : null) ?? (await getSuspensionByXId(xUser?.xId));
  if (suspension?.suspendedAt) {
    return { suspended: true as const, suspendedReason: suspension.suspendedReason };
  }

  // 全スペースを取得（終了済みは一覧に出さない。終了後はスペースURLでステータスのみ閲覧可）
  const allSpaces = await db.space.findMany({
    where: { endedAt: null },
    include: { user: true },
    orderBy: { createdAt: "desc" },
  });

  const hasXUser = !!xUser;
  return { suspended: false as const, suspendedReason: null, user, allSpaces, vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? "", hasXUser };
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
    // 🎵 開始時のBGM。曲を選んで作ると最初から自動再生（誰かが話し始めると自動 OFF）。
    //   「なし」でも部屋に入ってからホストパネルで流せる（bgmTrack は既定曲を入れておく）。
    const bgmChoice = formData.get("bgm");
    const bgm = bgmChoice === "none" ? null : isBgmTrackId(bgmChoice) ? bgmChoice : DEFAULT_BGM_TRACK;
    const space = await db.space.create({
      data: { name: name.trim(), userId: userId, isListed, bgmStartedAt: bgm ? new Date() : null, bgmTrack: bgm ?? DEFAULT_BGM_TRACK },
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
  const { user, allSpaces, vapidPublicKey, hasXUser } = loaderData.suspended
    ? { user: null, allSpaces: [], vapidPublicKey: "", hasXUser: false }
    : loaderData;
  const navigation = useNavigation();

  // フィルタリング
  // 自分のスペースは全て表示（プライベートなものも作成者には見えるようにするため）
  const mySpaces = user ? allSpaces.filter((s) => s.userId === user.id) : [];
  
  // 公開スペース一覧は isListed が true かつ、自分以外のスペースのみを表示
  const otherSpaces = allSpaces.filter((s) => 
    s.isListed === true && (user ? s.userId !== user.id : true)
  );

  const isSyncing = navigation.formData?.get("intent") === "sync-following";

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
                <Form method="post">
                  <input type="hidden" name="intent" value="sync-following" />
                  <button
                    type="submit"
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
                </Form>
              )}
            </HeaderMenu>

            {/* 右端はアイデンティティ（プロフィール or サインイン）のみ */}
            {user ? (
              <div className="flex items-center gap-3 min-w-0 bg-slate-800 px-4 py-2 rounded-full border border-slate-700">
                <img src={user.profileImageUrl} className="w-8 h-8 rounded-full shrink-0" alt="" />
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
                  <label className="flex-1 sm:flex-none">
                    <input type="radio" name="bgm" value="none" className="peer sr-only" />
                    <span className="flex items-center justify-center w-full text-center cursor-pointer select-none rounded-md px-3 py-1.5 text-xs text-slate-400 transition-colors hover:text-slate-200 peer-checked:bg-slate-600 peer-checked:text-white peer-checked:font-semibold peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400">なし</span>
                  </label>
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
        </div>

        {/* ゲストは「利用をもって同意」となるため、一覧からも規約へ到達できるようにする */}
        <LegalFooter className="pt-4 border-t border-slate-800" />
      </div>
    </div>
  );
}

// カード表示用（削除ボタンの条件分岐を追加）
// PWA インストール/アンインストールボタン。
// インストールは beforeinstallprompt を使って実行。アンインストールは Web API が無いため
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
    if (!deferred) {
      showAlert("お使いのブラウザのメニューから「アプリをインストール」または「ホーム画面に追加」を選んでください。", { title: "アプリのインストール", variant: "info" });
      return;
    }
    deferred.prompt();
    try { await deferred.userChoice; } catch { /* ユーザーがキャンセル */ }
    setDeferred(null);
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

// 🔔 プッシュ通知の購読/解除ボタン。公開スペース作成時の通知を受け取れるようにする。
function PushToggleButton({ vapidPublicKey }: { vapidPublicKey: string }) {
  const fetcher = useFetcher();
  const showAlert = useAlert();
  const [supported, setSupported] = React.useState(true);
  const [subscribed, setSubscribed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      setSupported(false);
      return;
    }
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setSubscribed(!!sub))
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