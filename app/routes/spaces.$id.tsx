import * as React from "react";
import { isRouteErrorResponse, useRouteError, data, redirect, useLoaderData, Link, Form, useNavigation, useRevalidator, useSubmit, useFetcher } from "react-router";
import { getSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { logOperation, getClientIp } from "~/utils/log.server";
import { rememberClientIp } from "~/utils/presence.server";
import { getRoomService, createJoinToken, createSpyToken } from "~/utils/livekit.server";
import { LiveKitRoom, RoomAudioRenderer, useParticipants, useLocalParticipant, useRoomContext } from "@livekit/components-react";
import { ConnectionState } from "livekit-client";
import { isbot } from "isbot";
import {
  SpeakerWaveIcon,
  ArrowLeftIcon,
  StarIcon,
  LinkIcon,
  PencilSquareIcon,
  CheckCircleIcon,
  XMarkIcon,
  MicrophoneIcon,
  EyeSlashIcon,
  ArrowRightEndOnRectangleIcon,
  ArrowLeftStartOnRectangleIcon,
  BellAlertIcon,
} from "@heroicons/react/24/outline";
import { StarIcon as StarIconSolid, CheckBadgeIcon as CheckBadgeIconSolid } from "@heroicons/react/24/solid";
import { useAlert, useConfirm } from "~/components/alert";
import { formatDuration, compareMessages } from "~/utils/message-format";
import { formatJst } from "~/utils/datetime";
import type { Route } from "./+types/spaces.$id";

// --- Loader ---
export async function loader({ request, params }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");
  const { id: spaceId } = params;

  // 🕵️ 管理者のこっそり入室（?spy=1）。完全不可視・聴取専用で入る（X連携不要）。
  const isSpy = session.get("isAdmin") === true && new URL(request.url).searchParams.get("spy") === "1";

  // "/spaces/new" は実在するスペースではなく（過去の作成画面の名残）、
  // ここに来ると 404「部屋が見つかりません」になってしまう。一覧へ寄せる。
  if (spaceId === "new") return redirect("/spaces");

  if (!xUser && !isSpy) {
    // 🕷️ OGPクローラー（X / Discord など）にはログインへリダイレクトせず、
    // 共有カード（ホストのアイコン＋タイトル）用の最小情報だけを返す
    if (isbot(request.headers.get("user-agent") ?? "")) {
      const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
      if (!space) throw data("スペースが見つかりません", { status: 404 });
      return { ogOnly: true as const, space, url: request.url };
    }
    session.set("auth_redirect_to", `/spaces/${spaceId}`);
    return redirect(`/auth/twitter?redirectTo=/spaces/${spaceId}`);
  }

  const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true, accessRequests: true } });
  if (!space) throw data("スペースが見つかりません", { status: 404 });

  // 🏁 終了済みスペース：入室処理やトークン発行は行わず、ステータス表示用の情報だけを返す。
  //   （終了後もURLでホスト・タイトル・配信時間・合計参加人数を確認できる）
  if (space.endedAt) {
    const durationSec = Math.max(0, Math.floor((space.endedAt.getTime() - space.createdAt.getTime()) / 1000));
    // 終了時刻は JST 固定で整形しておく（クライアント整形だとSSRとハイドレーション不一致になるため）。
    const endedAtLabel = formatJst(space.endedAt);
    return { ogOnly: false as const, ended: true as const, space, durationSec, totalParticipants: space.totalParticipants, endedAtLabel, url: request.url };
  }

  // 入退室記録（表示用）。LiveKit webhook が確定・保存した権威データを読む。
  //   自己申告ではないため、リロード/瞬断はサーバ側デバウンスで既に間引かれている。
  const presenceEvents = await db.spacePresenceEvent.findMany({
    where: { spaceId },
    orderBy: { at: "asc" },
    take: 200,
    select: { id: true, kind: true, name: true, profileImageUrl: true, at: true },
  });

  // 🕵️ スパイ（管理者・不可視）: 承認制などを一切通さず、hidden の聴取専用トークンを発行する。
  //   canPublish:false=発話不可 / hidden:true=他参加者に見えず入室音も出ない / canSubscribe:true=音声を聞ける
  //   canPublishData:true はチャット履歴同期(REQUEST_HISTORY 送信)のためだけに付与（送信UIは全て隠す）。
  if (isSpy) {
    const adminId = (session.get("adminId") as string) || "unknown";
    const spyUser = { xId: `__admin_${adminId}`, name: "（管理者・不可視）", username: "admin", profileImageUrl: "" };
    const token = await createSpyToken({ roomId: spaceId, identity: spyUser.xId, name: spyUser.name });
    return {
      ogOnly: false as const, ended: false as const, space, livekitUrl: process.env.LIVEKIT_WS_URL!, token,
      currentUser: spyUser, myAccess: undefined, url: request.url, isFollowingHost: false, requiresApproval: false, isSpy: true as const, presenceEvents,
    };
  }

  const isOwner = space.user.xId === xUser!.xId;
  let myAccess = space.accessRequests.find(r => r.userId === xUser!.xId);

  // このユーザーが入室に「承認」を要するか判定する。
  //  - 完全承認制(isApprovalRequired): 全ての非ホストが承認必須。
  //  - 通常: ホストがフォローしている人は自動入室。フォローしていない人は承認制と同じ扱い（申請→承認）。
  let requiresApproval = false;
  let isFollowed = false;
  if (!isOwner) {
    if (space.isApprovalRequired) {
      requiresApproval = true;
    } else {
      isFollowed = !!(await db.xFollowing.findFirst({
        where: { hostXId: space.user.xId.trim(), targetXId: String(xUser.xId).trim() },
      }));
      requiresApproval = !isFollowed;
    }
  }

  // ✅ 完全承認制が OFF のときは、フォロー済みユーザーを「自動的に承認(APPROVED)」する。
  //   単に承認をスキップするのではなくレコードを APPROVED 化することで、
  //   過去に完全承認制中に付いた DENIED 等の残骸があってもフォロー状態に基づき上書きされ、
  //   「完全承認制を外す＝フォロワーは自由参加に戻る」という本来の挙動になる。
  //   既に APPROVED のときは書き込まない（5秒ごとの再検証での無駄な更新を避ける）。
  if (!isOwner && !space.isApprovalRequired && isFollowed && myAccess?.status !== 'APPROVED') {
    myAccess = await db.spaceAccess.upsert({
      where: { spaceId_userId: { spaceId, userId: xUser.xId } },
      update: { status: 'APPROVED' },
      create: { spaceId, userId: xUser.xId, status: 'APPROVED', userName: xUser.name, profileImageUrl: xUser.profileImageUrl },
    });
  }

  // 拒否されている場合は強制的に弾く（自動承認の対象者は上で APPROVED 化済みのため、ここは通過する）
  if (myAccess?.status === 'DENIED') {
    throw data("システムエラーが発生しました。", { status: 403 });
  }

  // LiveKitトークン生成：ホスト or 承認不要 or 承認済み のとき発行
  let token: string | undefined = undefined;
  if (isOwner || !requiresApproval || myAccess?.status === 'APPROVED') {
    token = await createJoinToken({
      roomId: spaceId,
      identity: xUser.xId,
      name: xUser.name,
      profileImageUrl: xUser.profileImageUrl,
      username: xUser.username,
    });
    // webhook にはIPが乗らないので、入室できる本人のこのリクエストのIPを控えておく
    //（接続=webhook発火より前に実行され、入退室ログへ紐付けられる）。
    rememberClientIp(spaceId, xUser.xId, getClientIp(request));
  }

  // 通知フォロー状態（ホスト本人以外）: このホストを通知フォローしているか。
  // ※ 取得失敗（例: dev サーバ未再起動で旧 Prisma クライアント稼働時など）でも
  //   入室というコア機能はブロックしない。フォロー状態は表示上の情報にすぎない。
  let isFollowingHost = false;
  if (!isOwner) {
    try {
      isFollowingHost = !!(await db.notifyFollow.findUnique({
        where: { followerXId_hostXId: { followerXId: xUser.xId, hostXId: space.user.xId } },
      }));
    } catch (e) {
      console.error("[notifyFollow] 取得に失敗（入室は継続）", e);
    }
  }

  return { ogOnly: false as const, ended: false as const, space, livekitUrl: process.env.LIVEKIT_WS_URL!, token, currentUser: xUser, myAccess, url: request.url, isFollowingHost, requiresApproval, isSpy: false as const, presenceEvents };
}

// 🔗 リンク共有時のOGP（ホストのアイコン画像＋スペースタイトル）
export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: "Spaces" }];

  const { space, url } = loaderData;
  const title = space.name;
  const description = `@${space.user.username} が主催する音声スペース`;
  // Xのプロフィール画像は既定が小さい(_normal=48px)ため、カード向けに大きめ(_400x400)へ差し替え
  const image = (space.user.profileImageUrl || "").replace("_normal", "_400x400");

  return [
    { title },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { property: "og:type", content: "website" },
    { property: "og:site_name", content: "Spaces" },
    { property: "og:url", content: url },
    { property: "og:image", content: image },
    // 正方形(400x400)であることを明示 → アイコンを左寄せの正方形サムネイルとして描画させる
    { property: "og:image:width", content: "400" },
    { property: "og:image:height", content: "400" },
    { property: "og:image:alt", content: `${space.user.name} のアイコン` },
    // summary = 画像を左側の正方形サムネイルで表示（summary_large_image は上部に大きく表示）
    { name: "twitter:card", content: "summary" },
    { name: "twitter:title", content: title },
    { name: "twitter:description", content: description },
    { name: "twitter:image", content: image },
    { name: "twitter:image:alt", content: `${space.user.name} のアイコン` },
  ];
}

// --- Action ---
export async function action({ request, params }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");
  const { id: spaceId } = params;

  if (!xUser) return data({ error: "認証切れ" }, { status: 401 });

  const formData = await request.formData();
  const intent = formData.get("intent");

  // 🔔 通知フォロー / 解除（ホスト以外の視聴者が、このホストの公開スペース通知を受け取る）
  if (intent === "follow-host" || intent === "unfollow-host") {
    const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
    if (!space) return data({ error: "スペースが見つかりません" }, { status: 404 });
    const hostXId = space.user.xId;
    if (hostXId === xUser.xId) return data({ error: "自分自身はフォローできません" }, { status: 400 });
    if (intent === "follow-host") {
      await db.notifyFollow.upsert({
        where: { followerXId_hostXId: { followerXId: xUser.xId, hostXId } },
        update: { hostName: space.user.name, hostUsername: space.user.username, hostProfileImageUrl: space.user.profileImageUrl },
        create: { followerXId: xUser.xId, hostXId, hostName: space.user.name, hostUsername: space.user.username, hostProfileImageUrl: space.user.profileImageUrl },
      });
    } else {
      await db.notifyFollow.deleteMany({ where: { followerXId: xUser.xId, hostXId } });
    }
    await logOperation({
      request,
      action: intent === "follow-host" ? "space.follow-host" : "space.unfollow-host",
      outcome: "success",
      target: { type: "space", id: spaceId, name: space.name },
      detail: { hostXId },
    });
    return null;
  }

  // 1. 承認制切り替え
  if (intent === "toggle-approval") {
    const isNowRequired = formData.get("isApprovalRequired") === "true";
    await db.space.update({ where: { id: spaceId }, data: { isApprovalRequired: isNowRequired } });
    if (isNowRequired) {
      const svc = getRoomService();
      const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
      try {
        const participants = await svc.listParticipants(spaceId);
        for (const p of participants) {
          if (p.identity === space?.user.xId) continue;
          await db.spaceAccess.upsert({
            where: { spaceId_userId: { spaceId, userId: p.identity } },
            update: { status: 'APPROVED' },
            create: {
              spaceId, userId: p.identity, status: 'APPROVED',
              userName: p.name || 'Unknown', profileImageUrl: p.metadata ? JSON.parse(p.metadata).profileImageUrl : null
            }
          });
        }
      } catch (e) { console.error("参加者の自動承認処理でエラーが発生しました", e); }
    }
    await logOperation({
      request,
      action: "space.toggle-approval",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { isApprovalRequired: isNowRequired },
    });
    return null;
  }

  // 2. 表示公開設定の切り替え
  if (intent === "toggle-visibility") {
    const isNowListed = formData.get("isListed") === "true";
    await db.space.update({ where: { id: spaceId }, data: { isListed: isNowListed } });
    await logOperation({
      request,
      action: "space.toggle-visibility",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { isListed: isNowListed },
    });
    return null;
  }

  // 3. タイトル更新
  if (intent === "update-title") {
    const space = await db.space.findUnique({ where: { id: spaceId }, select: { userId: true, user: { select: { xId: true } } } });
    if (space?.user.xId !== xUser.xId) {
      await logOperation({
        request,
        action: "space.update-title",
        outcome: "denied",
        target: { type: "space", id: spaceId, name: undefined },
      });
      return data({ error: "権限がありません" }, { status: 403 });
    }
    const newName = formData.get("name") as string;
    if (!newName || newName.trim() === "") return data({ error: "タイトルを入力してください" }, { status: 400 });
    await db.space.update({ where: { id: spaceId }, data: { name: newName } });
    await logOperation({
      request,
      action: "space.update-title",
      outcome: "success",
      target: { type: "space", id: spaceId, name: newName },
      detail: { name: newName },
    });
    return { ok: true, intent: "update-title" as const };
  }

  if (intent === "request-access") {
    const space = await db.space.findUnique({ where: { id: spaceId } });
    if (!space?.isAcceptingRequests) {
      await logOperation({
        request,
        action: "space.request-access",
        outcome: "denied",
        target: { type: "space", id: spaceId, name: space?.name },
        detail: { targetUserId: xUser.xId },
      });
      return data({ error: "システムエラーが発生しました。もう一度お試しください。" }, { status: 500 });
    }
    await db.spaceAccess.upsert({
      where: { spaceId_userId: { spaceId, userId: xUser.xId } },
      update: { status: 'PENDING', userName: xUser.name, profileImageUrl: xUser.profileImageUrl },
      create: { spaceId, userId: xUser.xId, status: 'PENDING', userName: xUser.name, profileImageUrl: xUser.profileImageUrl }
    });
    await logOperation({
      request,
      action: "space.request-access",
      outcome: "success",
      target: { type: "space", id: spaceId, name: space.name },
      detail: { targetUserId: xUser.xId },
    });
    return null;
  }

  // 📣 催促：申請中のユーザーがホストへ催促する。remindedAt を現在時刻で更新し、
  //   ホスト側のポーリング（loader 再検証）でモーダル通知が発火する。
  //   連打防止は主にクライアント側のクールダウンで行うが、ここでは「申請中(PENDING)」のときのみ
  //   反映されるようにして、承認済み/拒否済みの催促を無効化する。
  if (intent === "remind-access") {
    await db.spaceAccess.updateMany({
      where: { spaceId, userId: xUser.xId, status: 'PENDING' },
      data: { remindedAt: new Date() },
    });
    await logOperation({
      request,
      action: "space.remind",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { targetUserId: xUser.xId },
    });
    return null;
  }

  if (intent === "toggle-requests") {
    const isNowAccepting = formData.get("isAcceptingRequests") === "true";
    await db.space.update({ where: { id: spaceId }, data: { isAcceptingRequests: isNowAccepting } });
    await logOperation({
      request,
      action: "space.toggle-requests",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { isAcceptingRequests: isNowAccepting },
    });
    return null;
  }

  if (intent === "approve-user") {
    const userId = formData.get("userId") as string;
    await db.spaceAccess.update({ where: { spaceId_userId: { spaceId, userId } }, data: { status: 'APPROVED' } });
    await logOperation({
      request,
      action: "space.approve-user",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { targetUserId: userId },
    });
    return null;
  }

  // 拒否機能
  if (intent === "deny-user") {
    const userId = formData.get("userId") as string;
    await db.spaceAccess.update({ where: { spaceId_userId: { spaceId, userId } }, data: { status: 'DENIED' } });
    const svc = getRoomService();
    try { await svc.removeParticipant(spaceId, userId); } catch (e) { console.error("強制退出の実行に失敗しました", e); }
    await logOperation({
      request,
      action: "space.deny-user",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { targetUserId: userId },
    });
    return null;
  }

  if (intent === "revoke-access") {
    const userId = formData.get("userId") as string;
    await db.spaceAccess.delete({ where: { spaceId_userId: { spaceId, userId } } });
    const svc = getRoomService();
    try { await svc.removeParticipant(spaceId, userId); } catch (e) { console.error("強制退出の実行に失敗しました", e); }
    await logOperation({
      request,
      action: "space.revoke-access",
      outcome: "success",
      target: { type: "space", id: spaceId, name: undefined },
      detail: { targetUserId: userId },
    });
    return null;
  }

  // 🙋 参加者の登録：入室したユニークなユーザーを記録し、合計参加人数の集計に使う。
  //   userId/表示情報はクライアントを信用せず、セッションの xUser から採用する。
  if (intent === "register-participant") {
    const space = await db.space.findUnique({ where: { id: spaceId }, select: { endedAt: true } });
    if (!space || space.endedAt) return null;
    await db.spaceParticipant.upsert({
      where: { spaceId_userId: { spaceId, userId: xUser.xId } },
      update: { name: xUser.name, profileImageUrl: xUser.profileImageUrl },
      create: { spaceId, userId: xUser.xId, name: xUser.name, profileImageUrl: xUser.profileImageUrl },
    });
    return null;
  }

  if (intent === "close-room") {
    const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
    if (!space || space.user.xId !== xUser.xId) {
      await logOperation({
        request,
        action: "space.close",
        outcome: "denied",
        target: { type: "space", id: spaceId, name: space?.name },
      });
      return data({ error: "権限がありません" }, { status: 403 });
    }
    // 既に終了済みなら二重処理せずステータスへ。
    if (space.endedAt) return redirect(`/spaces/${spaceId}`);
    // ⚠️ 先に「終了済み」を確定させてから LiveKit ルームを削除する。
    //   逆順だと、削除による切断→参加者側の再検証が endedAt 未確定のタイミングで走り、
    //   ステータス画面ではなく通常画面/一覧に流れてしまう。
    const total = await db.spaceParticipant.count({ where: { spaceId } });
    await db.space.update({ where: { id: spaceId }, data: { endedAt: new Date(), totalParticipants: total } });
    const svc = getRoomService();
    try { await svc.deleteRoom(spaceId); } catch (e) { }
    await logOperation({
      request,
      action: "space.close",
      outcome: "success",
      target: { type: "space", id: spaceId, name: space.name },
      detail: { totalParticipants: total },
    });
    return redirect(`/spaces/${spaceId}`);
  }

  return null;
}

// --- KickHandler ---
// LiveKit から切断された事実だけを親に通知する。切断後の遷移先（終了ステータス or 一覧）は
// データメッセージのタイミングに頼らず、サーバの状態を再検証して決める（親の SpaceLive 側）。
function KickHandler({ onDisconnected }: { onDisconnected: () => void }) {
  const room = useRoomContext();
  React.useEffect(() => {
    const handler = () => onDisconnected();
    room.on("disconnected", handler);
    return () => { room.off("disconnected", handler); };
  }, [room, onDisconnected]);
  return null;
}

// ⏱ 経過時間の表示。SSRとの不一致を避けるため初期値は開始時刻（=00:00）にし、
// マウント後に実時刻で1秒ごとに更新する。
function ElapsedTimer({ startedAt }: { startedAt: string | Date }) {
  const start = React.useMemo(() => new Date(startedAt).getTime(), [startedAt]);
  const [now, setNow] = React.useState(start);
  React.useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  return (
    <div className="flex items-center gap-1.5 bg-slate-850 border border-slate-700 rounded-full px-3 py-1 text-sm font-bold tabular-nums text-slate-200" title="経過時間">
      <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" aria-hidden />
      {formatDuration(sec)}
    </div>
  );
}

// 入室した本人をサーバに登録する（合計参加人数の集計用）。接続完了後に一度だけ送信。
// userId・表示情報はサーバ側でセッションから採用するため、ここでは intent のみ送る。
function ParticipantRegistrar() {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const fetcher = useFetcher();
  const doneRef = React.useRef(false);
  React.useEffect(() => {
    if (doneRef.current) return;
    if (room.state !== ConnectionState.Connected) return;
    if (!localParticipant?.identity) return;
    doneRef.current = true;
    fetcher.submit({ intent: "register-participant" }, { method: "post" });
  }, [room.state, localParticipant?.identity, fetcher]);
  return null;
}

// 🏁 終了済みスペースのステータス画面：ホスト・タイトル・配信時間・合計参加人数を表示する。
function SpaceEndedStatus({ space, durationSec, totalParticipants, endedAtLabel }: { space: any; durationSec: number; totalParticipants: number; endedAtLabel: string }) {
  const avatar = (space.user?.profileImageUrl || "").replace("_normal", "_400x400") || "/default-avatar.svg";
  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-md bg-slate-800/60 border border-slate-700 rounded-2xl p-6 sm:p-8 text-center space-y-6">
        <span className="inline-block text-[10px] font-bold uppercase tracking-wider text-slate-300 bg-slate-700/60 px-3 py-1 rounded-full border border-slate-600">
          ■ 終了しました
        </span>
        <div className="flex flex-col items-center gap-3">
          <img src={avatar} className="w-16 h-16 rounded-full object-cover border border-slate-600" alt="" />
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold wrap-break-word">{space.name}</h1>
            <p className="text-sm text-slate-400 mt-1">
              Host: {space.user?.name} <span className="text-slate-500">@{space.user?.username}</span>
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="bg-slate-900/60 border border-slate-700 rounded-xl p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">配信時間</p>
            <p className="text-2xl font-extrabold mt-1 tabular-nums">{formatDuration(durationSec)}</p>
          </div>
          <div className="bg-slate-900/60 border border-slate-700 rounded-xl p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">合計参加人数</p>
            <p className="text-2xl font-extrabold mt-1 tabular-nums">
              {totalParticipants}<span className="text-sm font-bold text-slate-400 ml-0.5">人</span>
            </p>
          </div>
        </div>
        <p className="text-xs text-slate-500">
          終了時刻: <span className="text-slate-300 font-semibold tabular-nums">{endedAtLabel}</span>
        </p>
        <Link to="/spaces" className="block w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-xl font-bold transition-colors">
          スペース一覧へ
        </Link>
      </div>
    </div>
  );
}

// --- Main Component ---
// ここでは「OGPクローラー」「終了済み(ステータス)」「開催中(ライブ)」を別コンポーネントに分岐する。
// こうすることで、開催中→終了への切り替わり時も同一コンポーネント内で Hooks の数が変わらず安全。
export default function SpaceDetail() {
  const loaderData = useLoaderData<typeof loader>();

  // 🕷️ OGPクローラー向けの最小レンダリング（JSは実行されず、必要なのは<head>のOGタグのみ）
  if (loaderData.ogOnly) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6 text-center">
        <p className="text-slate-400 text-sm">このスペースに参加するにはログインが必要です。</p>
      </div>
    );
  }

  // 🏁 終了済みスペースはステータス画面を表示
  if (loaderData.ended) {
    return <SpaceEndedStatus space={loaderData.space} durationSec={loaderData.durationSec} totalParticipants={loaderData.totalParticipants} endedAtLabel={loaderData.endedAtLabel} />;
  }

  return <SpaceLive />;
}

function SpaceLive() {
  const loaderData = useLoaderData<typeof loader>();
  // 親（SpaceDetail）で分岐済み。ここでの絞り込みは型のためで、実際には常に false。
  if (loaderData.ogOnly || loaderData.ended) return null;

  const { space, livekitUrl, token, currentUser, myAccess, isFollowingHost, requiresApproval, isSpy, presenceEvents } = loaderData;

  // LiveKitのトークンはクライアント側で固定する。
  // loaderは5秒ごとの revalidate 都度に新しいJWT(iat/expが異なる=文字列が変わる)を発行するため、
  // これをそのまま LiveKitRoom に渡すと token 変化のたびに再接続が走り、
  // "disconnected" → KickHandler で /spaces に飛ばされる（＝勝手に退出させられる）。
  // 参加者リストも安定せずアイコン・ニックネームが消える。
  // 同一identityのJWTは有効期限内は使い回せるので、最初に得た有効トークンを固定する。
  const tokenRef = React.useRef<string | undefined>(undefined);
  if (token && !tokenRef.current) tokenRef.current = token;
  const stableToken = tokenRef.current;

  const [reactions, setReactions] = React.useState<Record<string, string>>({});
  const [messages, setMessages] = React.useState<Array<{ id: string, sender: string, text: string, timestamp: string }>>([]);
  const [isAudioStarted, setIsAudioStarted] = React.useState(false);
  const [toasts, setToasts] = React.useState<Array<{ id: string; message: string; emoji?: string }>>([]);
  const seenPendingRef = React.useRef<Set<string> | null>(null);
  const dismissToast = React.useCallback((id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);
  // 申請時の軽い通知音（高め2音）。
  const playPing = React.useCallback(() => playTone({ freqs: [880, 1174.66], gain: 0.14, duration: 0.36 }), []);
  // 📣 催促の通知音：通常より大きく（gain 0.5）、3回連続で鳴らす。
  const playUrgent = React.useCallback(() => {
    for (let i = 0; i < 3; i++) {
      setTimeout(() => playTone({ freqs: [988, 1318.51], gain: 0.5, duration: 0.4, type: "square" }), i * 450);
    }
  }, []);

  // 📣 催促関連の状態。
  //  - nowTs: 1画面共通の現在時刻（0.5秒毎）。SSR不一致回避のため初期値0（マウント後に実時刻へ）。
  //  - localNudgeMs: 申請者が催促を押した直後の楽観的タイムスタンプ（サーバ反映前でもクールダウン開始）。
  //  - nudges: ホスト側で表示する催促モーダルのキュー（申請オブジェクト）。
  //  - seenRemindersRef: ホストが既に検知済みの userId→remindedAt(ms)。新しい催促だけを拾う。
  const [nowTs, setNowTs] = React.useState(0);
  const [localNudgeMs, setLocalNudgeMs] = React.useState(0);
  const [nudges, setNudges] = React.useState<Array<{ userId: string; userName?: string | null; profileImageUrl?: string | null }>>([]);
  const seenRemindersRef = React.useRef<Map<string, number> | null>(null);
  React.useEffect(() => {
    setNowTs(Date.now());
    const id = setInterval(() => setNowTs(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  const prevMyAccessRef = React.useRef(myAccess);
  const isAuthorized = currentUser.xId === space.user.xId || !requiresApproval || myAccess?.status === 'APPROVED';
  const messagesRef = React.useRef<any[]>([]);
  const revalidator = useRevalidator();
  const fetcher = useFetcher();
  const titleFetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const submit = useSubmit();
  const showAlert = useAlert();
  const confirmDialog = useConfirm();

  // タイトル保存の完了表示。保存成功（fetcherが idle かつ ok）を検知して
  // 「✅ 保存しました」を一時的に表示する。
  const [titleSaved, setTitleSaved] = React.useState(false);
  React.useEffect(() => {
    if (titleFetcher.state === "idle" && titleFetcher.data?.ok) {
      setTitleSaved(true);
      const t = setTimeout(() => setTitleSaved(false), 2500);
      return () => clearTimeout(t);
    }
  }, [titleFetcher.state, titleFetcher.data]);
  React.useEffect(() => {
    if (titleFetcher.data?.error) showAlert(titleFetcher.data.error, { variant: "error" });
  }, [titleFetcher.data, showAlert]);

  // 強制退出の検知（承認済み → 権限消失）。
  //  ⚠️ 下の「切断→一覧へ自動遷移」より先に宣言して先に実行させるのが重要。
  //     こうすると同一コミット内で kickNotifiedRef を立ててから自動遷移の判定が走り、
  //     退出モーダルを一瞬で閉じて /spaces へ飛んでしまうのを防げる（遷移はモーダルのOKに委ねる）。
  const kickNotifiedRef = React.useRef(false);
  React.useEffect(() => {
    const wasAuthorized = prevMyAccessRef.current?.status === 'APPROVED';
    const isNowUnauthorized = requiresApproval && !myAccess;
    if (wasAuthorized && isNowUnauthorized && currentUser.xId !== space.user.xId && !kickNotifiedRef.current) {
      kickNotifiedRef.current = true;
      showAlert("ホストによって退出させられました。", { variant: "error", confirmLabel: "一覧へ戻る", onClose: () => { window.location.href = "/spaces"; } });
    }
    prevMyAccessRef.current = myAccess;
  }, [myAccess, requiresApproval, currentUser.xId, space.user.xId, showAlert]);

  // LiveKit 切断時の遷移。切断理由（終了 or 強制退出/回線断）はデータメッセージのタイミングに
  // 頼らず、サーバ状態の再検証で判定する。
  //  - ホストが閉じた場合: サーバで endedAt が確定 → 再検証で loaderData.ended=true になり、
  //    親(SpaceDetail)がステータス画面へ差し替える（このコンポーネントはアンマウントされ、
  //    下の /spaces リダイレクトは発火しない）。
  //  - 強制退出: 上の effect が退出モーダルを表示する。ここでは自動遷移せず（kickNotifiedRef）、
  //    モーダルの「一覧へ戻る」で /spaces へ遷移させる。
  //  - それ以外（回線断など）: 再検証しても終了にならないため一覧へ戻す。
  const disconnectedRef = React.useRef(false);
  const handleRoomDisconnected = React.useCallback(() => {
    if (disconnectedRef.current) return;
    disconnectedRef.current = true;
    revalidator.revalidate();
  }, [revalidator]);
  React.useEffect(() => {
    if (disconnectedRef.current && revalidator.state === "idle" && !kickNotifiedRef.current) {
      window.location.href = "/spaces";
    }
  }, [revalidator.state]);

  React.useEffect(() => { messagesRef.current = messages; }, [messages]);

  // 定期的なデータ同期 (ゲスト側も更新されるように変更)
  React.useEffect(() => {
    const interval = setInterval(() => { revalidator.revalidate(); }, 5000);
    return () => clearInterval(interval);
  }, [revalidator]);

  // ホストのみ：新しい参加申請(PENDING)を検知して右上にトースト通知を出す
  React.useEffect(() => {
    if (currentUser.xId !== space.user.xId) return;
    const pendingIds = new Set(space.accessRequests.filter((r) => r.status === 'PENDING').map((r) => r.userId));
    if (seenPendingRef.current === null) {
      // 初回ロード時に既にある申請では通知しない（既知として記録）
      seenPendingRef.current = pendingIds;
      return;
    }
    const fresh = space.accessRequests.filter((r) => r.status === 'PENDING' && !seenPendingRef.current!.has(r.userId));
    if (fresh.length > 0) {
      setToasts((prev) => [
        ...prev,
        ...fresh.map((r, i) => ({ id: `${r.userId}-${Date.now()}-${i}`, message: `${r.userName || r.userId} さんから参加申請が届きました` })),
      ]);
      playPing();
    }
    seenPendingRef.current = pendingIds;
  }, [space.accessRequests, currentUser.xId, space.user.xId, playPing]);

  // ホストのみ：申請者からの「催促」(remindedAt の更新)を検知し、モーダル＋大音量通知(3回)を出す。
  React.useEffect(() => {
    if (currentUser.xId !== space.user.xId) return;
    const reminded = space.accessRequests.filter((r) => r.status === 'PENDING' && r.remindedAt);
    const toMs = (r: typeof reminded[number]) => new Date(r.remindedAt as any).getTime();

    if (seenRemindersRef.current === null) {
      // 初回ロード時に既にある催促では通知しない（既知として記録）。
      seenRemindersRef.current = new Map(reminded.map((r) => [r.userId, toMs(r)]));
      return;
    }

    const fresh = reminded.filter((r) => toMs(r) > (seenRemindersRef.current!.get(r.userId) ?? 0));
    if (fresh.length > 0) {
      setNudges((prev) => {
        // 同じユーザーの催促がキューに既にあれば重複追加しない（情報だけ最新化）。
        const others = prev.filter((n) => !fresh.some((f) => f.userId === n.userId));
        return [...others, ...fresh.map((r) => ({ userId: r.userId, userName: r.userName, profileImageUrl: r.profileImageUrl }))];
      });
      playUrgent();
    }
    for (const r of reminded) seenRemindersRef.current.set(r.userId, toMs(r));
  }, [space.accessRequests, currentUser.xId, space.user.xId, playUrgent]);

  // 既に承認/拒否された（=PENDINGでなくなった）申請の催促モーダルはキューから取り除く。
  React.useEffect(() => {
    const stillPending = new Set(space.accessRequests.filter((r) => r.status === 'PENDING').map((r) => r.userId));
    setNudges((prev) => {
      const next = prev.filter((n) => stillPending.has(n.userId));
      return next.length === prev.length ? prev : next;
    });
  }, [space.accessRequests]);

  const dismissNudge = React.useCallback((userId: string) => {
    setNudges((prev) => prev.filter((n) => n.userId !== userId));
  }, []);

  // 申請者が「催促する」を押したとき。楽観的に localNudgeMs を進めてクールダウンを即開始し、
  // サーバへ remind-access を送る（remindedAt が更新される）。
  const sendRemind = React.useCallback(() => {
    setLocalNudgeMs(Date.now());
    fetcher.submit({ intent: "remind-access" }, { method: "post" });
  }, [fetcher]);

  const needsApproval = requiresApproval && currentUser.xId !== space.user.xId && myAccess?.status !== 'APPROVED';

  // 📣 催促ボタンの表示制御（申請中の画面で使用）。
  //  基準時刻 = max(申請日時, 最終催促日時, 楽観的催促時刻)。基準から10秒経過で押下可能。
  const reqAtMs = myAccess?.updatedAt ? new Date(myAccess.updatedAt as any).getTime() : 0;
  const remindedAtMs = myAccess?.remindedAt ? new Date(myAccess.remindedAt as any).getTime() : 0;
  const nudgeBaseMs = Math.max(reqAtMs, remindedAtMs, localNudgeMs);
  const hasNudged = remindedAtMs > 0 || localNudgeMs > 0;
  const canRemind = nowTs > 0 && nudgeBaseMs > 0 && nowTs - nudgeBaseMs >= 10000;
  const nudgeRemainingSec = nowTs > 0 && nudgeBaseMs > 0 ? Math.max(0, Math.ceil((nudgeBaseMs + 10000 - nowTs) / 1000)) : 10;

  React.useEffect(() => {
    if (fetcher.data?.error) showAlert(fetcher.data.error, { variant: "error" });
  }, [fetcher.data, showAlert]);

  if (needsApproval) {
    const isPending = myAccess?.status === 'PENDING';
    const isDenied = myAccess?.status === 'DENIED';
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-900 text-white">
        <div className="text-center space-y-4 p-6">
          {isDenied ? (
            <div className="bg-rose-900/20 p-6 rounded-lg border border-rose-900 text-rose-400">
              <h2 className="text-xl font-bold mb-2">入室できません</h2>
              <p className="text-sm">システムエラーが発生しました</p>
            </div>
          ) : isPending ? (
            <>
              <h2 className="text-xl font-bold">申請中</h2>
              <p className="text-slate-400 text-sm">ホストが承認するまでお待ちください...</p>
              <div className="w-8 h-8 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin mx-auto"></div>
              {/* 📣 催促：申請から10秒経過で催促ボタンを表示。押下後は10秒のクールダウン（連打不可）。 */}
              {canRemind ? (
                <button
                  type="button"
                  onClick={sendRemind}
                  className="mt-2 inline-flex items-center gap-2 bg-amber-500 hover:bg-amber-400 text-slate-900 font-bold px-5 py-2.5 rounded-lg transition-colors active:scale-[0.98]"
                >
                  <BellAlertIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
                  ホストに催促する
                </button>
              ) : hasNudged ? (
                <p className="text-xs text-slate-500">催促しました。あと {nudgeRemainingSec} 秒で再度催促できます。</p>
              ) : (
                <p className="text-[11px] text-slate-600">あと {nudgeRemainingSec} 秒で「催促」できます</p>
              )}
            </>
          ) : (
            <>
              <h2 className="text-xl font-bold">入室リクエスト</h2>
              <p className="text-slate-400 text-sm">このスペースは参加に主催者の承認が必要です。参加を申請してください。</p>
              <fetcher.Form method="post">
                <input type="hidden" name="intent" value="request-access" />
                <button type="submit" disabled={fetcher.state === "submitting"} className="w-full bg-indigo-600 py-3 rounded-lg font-bold">
                  {fetcher.state === "submitting" ? "送信中..." : "入室を申請する"}
                </button>
              </fetcher.Form>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      {/* 📣 催促モーダル（ホストのみ）：申請者からの催促を大きく通知し、その場で承認/拒否できる。 */}
      {currentUser.xId === space.user.xId && nudges.length > 0 && (
        <NudgeModal
          nudge={nudges[0]}
          remaining={nudges.length - 1}
          onApprove={() => { fetcher.submit({ intent: "approve-user", userId: nudges[0].userId }, { method: "post" }); dismissNudge(nudges[0].userId); }}
          onDeny={async () => { if (await confirmDialog("この参加申請を拒否しますか？", { variant: "error", confirmLabel: "拒否する" })) { fetcher.submit({ intent: "deny-user", userId: nudges[0].userId }, { method: "post" }); dismissNudge(nudges[0].userId); } }}
          onDismiss={() => dismissNudge(nudges[0].userId)}
        />
      )}
      {!isAudioStarted && (
        <div className="fixed inset-0 bg-slate-900/90 z-50 flex items-center justify-center p-6 text-center">
          <div className="bg-slate-800 p-8 rounded-2xl border border-slate-700 shadow-2xl w-full max-w-md">
            <h2 className="text-xl font-bold mb-6">準備完了</h2>
            <button onClick={() => setIsAudioStarted(true)} className="w-full inline-flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-500 py-4 rounded-xl font-bold transition-all text-lg"><SpeakerWaveIcon className="w-6 h-6 shrink-0" aria-hidden="true" />音声を聞く</button>
          </div>
        </div>
      )}
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex justify-between items-center text-sm">
          <Link to={isSpy ? "/admin" : "/spaces"} className="inline-flex items-center gap-1 text-slate-400 hover:text-indigo-400"><ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />{isSpy ? "管理画面" : "一覧"}</Link>
          {/* ⏱ 経過時間（開催開始からの経過）を画面上部に表示 */}
          <ElapsedTimer startedAt={space.createdAt} />
          {isSpy ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-3 py-1 rounded-full border border-indigo-700 bg-indigo-900/40 text-indigo-200"><EyeSlashIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />不可視で閲覧中</span>
          ) : (
            <div className="flex items-center space-x-2 bg-slate-850 px-3 py-1 rounded-full border border-slate-700">
              <span className="text-slate-400">@{currentUser.username}</span>
              <Form method="post" action="/auth/signout"><button type="submit" className="text-rose-400 text-xs">退出</button></Form>
            </div>
          )}
        </div>

        {isSpy && (
          <div className="flex items-start gap-2 bg-indigo-950/40 border border-indigo-800/60 text-indigo-200 text-xs rounded-lg px-4 py-3">
            <EyeSlashIcon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>管理者として<strong className="mx-1">完全に不可視・聴取専用</strong>で閲覧しています。他の参加者にはあなたは見えず、参加人数にも数えられません。発言・チャット・リアクションは送れません。</span>
          </div>
        )}

        <LiveKitRoom key={isAuthorized ? "authorized" : "unauthorized"} video={false} audio={false} token={stableToken} serverUrl={livekitUrl} connect={!!stableToken && isAuthorized} className="bg-slate-800/60 border border-slate-700 rounded-xl p-4 sm:p-6 flex flex-col">
          <KickHandler onDisconnected={handleRoomDisconnected} />
          {/* スパイは参加者として記録しない（合計参加人数に計上しない） */}
          {!isSpy && <ParticipantRegistrar />}
          <RoomEventListener setMessages={setMessages} messagesRef={messagesRef} setReactions={setReactions} setToasts={setToasts} />
          
          <div className="flex flex-col gap-4 mb-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-start">
              <div className="flex-1 min-w-0">
                <span className="text-[10px] font-bold uppercase text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">● LIVE</span>
                {currentUser.xId === space.user.xId ? (
                  <TitleEditor currentName={space.name} fetcher={titleFetcher} saved={titleSaved} />
                ) : (
                  <h1 className="text-xl sm:text-2xl font-extrabold mt-1 wrap-break-word">{space.name}</h1>
                )}
                <p className="text-xs text-slate-400">Host: @{space.user.username}</p>
                {!isSpy && currentUser.xId !== space.user.xId && (
                  <fetcher.Form method="post" className="mt-2">
                    <input type="hidden" name="intent" value={isFollowingHost ? "unfollow-host" : "follow-host"} />
                    <button
                      type="submit"
                      title="このホストが公開スペースを開いたら通知を受け取ります"
                      className={`flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full border transition-colors active:scale-[0.98] ${isFollowingHost ? "bg-slate-700 hover:bg-slate-600 text-slate-200 border-slate-600" : "bg-indigo-600 hover:bg-indigo-500 text-white border-indigo-500"}`}
                    >
                      {isFollowingHost ? (
                        <><StarIconSolid className="w-4 h-4 shrink-0" aria-hidden="true" />通知フォロー中</>
                      ) : (
                        <><StarIcon className="w-4 h-4 shrink-0" aria-hidden="true" />通知フォロー</>
                      )}
                    </button>
                  </fetcher.Form>
                )}
              </div>
              {/* 共有系（安全な操作）。スパイ時は共有導線を出さない（?spy=1 付きURL流出も防ぐ）。 */}
              {!isSpy && (
              <div className="flex flex-wrap gap-2 shrink-0 sm:justify-end sm:max-w-[60%]">
                <button
                  onClick={() => { navigator.clipboard.writeText(window.location.href); showAlert("URLをコピーしました", { variant: "success" }); }}
                  className="inline-flex items-center gap-1.5 text-xs bg-slate-700 hover:bg-slate-600 px-3 py-2 rounded-lg text-white font-bold transition-colors"
                >
                  <LinkIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  URLをコピー
                </button>
                {currentUser.xId === space.user.xId && (
                  <button
                    onClick={() => {
                      const text = `🎧「${space.name}」で音声スペースを開催中！\n下のリンクから気軽に参加してください👇\n`;
                      const shareUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(window.location.href)}`;
                      window.open(shareUrl, "_blank", "noopener,noreferrer");
                    }}
                    className="text-xs bg-black hover:bg-slate-800 border border-slate-600 px-3 py-2 rounded-lg text-white font-bold transition-colors"
                  >
                    𝕏 で参加を呼びかける
                  </button>
                )}
              </div>
              )}
            </div>

            {currentUser.xId === space.user.xId && (
              <div className="bg-slate-800 p-4 rounded-lg border border-slate-700 space-y-4">
                <Form method="post">
                  <input type="hidden" name="intent" value="toggle-approval" />
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" name="isApprovalRequired" value={space.isApprovalRequired ? "false" : "true"} onChange={(e) => submit(e.currentTarget.form)} defaultChecked={space.isApprovalRequired} className="accent-indigo-500" />
                    <span className="text-sm font-bold text-white">完全承認制にする</span>
                  </label>
                  <p className="text-xs text-slate-400 mt-1 ml-6">
                    ONで全員承認が必要。OFFでも、あなたがフォローしていない人は承認制と同じく申請・承認が必要です。
                  </p>
                </Form>
                <Form method="post">
                  <input type="hidden" name="intent" value="toggle-requests" />
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" name="isAcceptingRequests" value={space.isAcceptingRequests ? "false" : "true"} onChange={(e) => submit(e.currentTarget.form)} defaultChecked={space.isAcceptingRequests} className="accent-indigo-500" />
                    <span className="text-sm font-bold text-white">入室申請を受け付ける</span>
                  </label>
                </Form>
                <Form method="post">
                  <input type="hidden" name="intent" value="toggle-visibility" />
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" name="isListed" value={space.isListed ? "false" : "true"} onChange={(e) => submit(e.currentTarget.form)} defaultChecked={space.isListed} className="accent-indigo-500" />
                    <span className="text-sm font-bold text-white">公開スペース一覧に表示する</span>
                  </label>
                </Form>
                
                <AccordionPanel title="参加リクエスト・管理" defaultOpen={false} badges={(() => {
                  const base = "inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 text-[10px] font-bold rounded-full";
                  const pending = space.accessRequests.filter(r => r.status === 'PENDING').length;
                  const approved = space.accessRequests.filter(r => r.status === 'APPROVED').length;
                  const denied = space.accessRequests.filter(r => r.status === 'DENIED').length;
                  return (
                    <span className="flex items-center gap-1 ml-2">
                      {pending > 0 && <span title="未処理" className={`${base} bg-rose-600 text-white`}>{pending}</span>}
                      {approved > 0 && <span title="承認済み" className={`${base} bg-emerald-900 text-emerald-300`}>{approved}</span>}
                      {denied > 0 && <span title="拒否" className={`${base} bg-slate-700 text-slate-300`}>{denied}</span>}
                    </span>
                  );
                })()}>
                  {space.accessRequests.length === 0 && (
                    <p className="text-xs text-slate-500 italic px-1 pb-1">まだ参加リクエストはありません</p>
                  )}
                  {space.accessRequests.map(req => (
                    <div key={req.userId} className="flex justify-between items-center text-sm mb-2 p-2 bg-slate-700/30 rounded">
                      <div className="flex items-center gap-2">
                        <img src={req.profileImageUrl || "/default-avatar.svg"} className="w-6 h-6 rounded-full" alt="" />
                        <span>{req.userName || req.userId}</span>
                        <span className={`text-[9px] px-1.5 rounded ${req.status === 'APPROVED' ? 'bg-emerald-900 text-emerald-300' : req.status === 'DENIED' ? 'bg-rose-900 text-rose-300' : 'bg-amber-900 text-amber-300'}`}>
                          {req.status === 'APPROVED' ? '承認済み' : req.status === 'DENIED' ? '拒否' : '申請中'}
                        </span>
                      </div>
                      <fetcher.Form method="post">
                        <input type="hidden" name="userId" value={req.userId} />
                        {req.status === 'PENDING' ? (
                          <div className="flex gap-2">
                            <button name="intent" value="approve-user" className="bg-emerald-600 px-3 py-1 rounded text-xs hover:bg-emerald-500">承認</button>
                            <button type="button" onClick={async () => { if (await confirmDialog("この参加申請を拒否しますか？", { variant: "error", confirmLabel: "拒否する" })) { fetcher.submit({ intent: "deny-user", userId: req.userId }, { method: "post" }); } }} className="bg-rose-800 px-3 py-1 rounded text-xs hover:bg-rose-700">拒否</button>
                          </div>
                        ) : (
                          <button type="button" className="bg-rose-600 px-3 py-1 rounded text-xs hover:bg-rose-500" onClick={async () => { if (await confirmDialog("このユーザーを強制退出させますか？", { variant: "error", confirmLabel: "退出させる" })) { fetcher.submit({ intent: "revoke-access", userId: req.userId }, { method: "post" }); } }}>退出させる</button>
                        )}
                      </fetcher.Form>
                    </div>
                  ))}
                </AccordionPanel>

                {/* 危険な操作：共有ボタン群から離して誤操作を防止 */}
                <div className="border-t border-rose-900/50 pt-3">
                  <h3 className="text-xs font-bold text-rose-400 mb-2">危険な操作</h3>
                  <CloseRoomButton />
                </div>
              </div>
            )}
          </div>
          
          <div className="flex-1"><h2 className="text-sm font-semibold text-slate-300 mb-4">参加者</h2><ParticipantList reactions={reactions} spy={isSpy} /></div>

          <div className="mt-4 border-t border-slate-700 py-3">
            <div className="flex justify-center items-center gap-4">
              {/* スパイは発話不可（マイク非表示）。音声再生のみ行う。 */}
              {isSpy ? (
                <span className="inline-flex items-center gap-2 text-sm text-indigo-300"><SpeakerWaveIcon className="w-5 h-5 shrink-0" aria-hidden="true" />聴取中（不可視）</span>
              ) : (
                <AudioController />
              )}
              {isAudioStarted && <RoomAudioRenderer />}
            </div>
          </div>
          <div className="pt-4 border-t border-slate-700 flex flex-col gap-4">
            {!isSpy && <ReactionController setReactions={setReactions} />}
            <RoomContextWrapper setMessages={setMessages} messages={messages} spy={isSpy} />
            {/* チャットの下：入退室記録（LiveKit webhook が確定した DB データを loader 経由で描画）。 */}
            <PresenceLog events={presenceEvents} />
          </div>
        </LiveKitRoom>
      </div>
    </div>
  );
}

// 入退室記録。LiveKit webhook が確定・保存した DB イベント（loader 経由）から描画する。
//   サーバ側で猶予つきデバウンス済みのため、意図せぬリロード/瞬断は含まれない。
//   5秒ごとの loader 再検証で、ほぼ即時に最新へ更新される（全ユーザー同一内容）。
type PresenceEvent = { id: string; kind: string; name: string | null; profileImageUrl: string | null; at: string | Date };
function PresenceLog({ events }: { events: PresenceEvent[] }) {
  const listRef = React.useRef<HTMLDivElement>(null);

  // 記録が増えたら最下部へ自動スクロール
  React.useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [events.length]);

  return (
    <div>
      <h2 className="text-sm font-semibold text-slate-300 mb-2">入退室記録</h2>
      <div ref={listRef} className="max-h-40 overflow-y-auto bg-slate-900/40 border border-slate-700 rounded-lg p-2 space-y-1">
        {events.length === 0 ? (
          <p className="text-xs text-slate-500 italic text-center py-2">まだ入退室の記録はありません</p>
        ) : (
          events.map((e) => (
            <div key={e.id} className="flex items-center gap-2 text-xs">
              {e.kind === "leave" ? (
                <ArrowLeftStartOnRectangleIcon className="w-4 h-4 shrink-0 text-rose-400" aria-hidden="true" />
              ) : (
                <ArrowRightEndOnRectangleIcon className="w-4 h-4 shrink-0 text-emerald-400" aria-hidden="true" />
              )}
              <img src={e.profileImageUrl || "/default-avatar.svg"} className="w-5 h-5 rounded-full shrink-0" alt="" />
              <span className="text-slate-200 truncate min-w-0 flex-1">{e.name || "参加者"}</span>
              <span className="shrink-0 text-slate-400">{e.kind === "join" ? "入室" : "退室"}</span>
              {e.at && (
                <span className="shrink-0 text-slate-500 tabular-nums">
                  {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function RoomContextWrapper({ setMessages, messages, spy }: any) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  return <ChatBox messages={messages} setMessages={setMessages} room={room} localParticipant={localParticipant} spy={spy} />
}

// --- Components ---
// ホスト向けのタイトル編集フォーム。現在のタイトルと差分がない（または空）ときは
// 保存ボタンをグレーアウトして誤送信を防ぐ。currentName が変わったら入力値を同期する。
function TitleEditor({ currentName, fetcher, saved }: { currentName: string; fetcher: ReturnType<typeof useFetcher<{ ok?: boolean; error?: string }>>; saved: boolean }) {
  const [value, setValue] = React.useState(currentName);
  // 保存反映後など、外部でタイトルが変わったら入力値を追従させる。
  React.useEffect(() => { setValue(currentName); }, [currentName]);
  const trimmed = value.trim();
  const isUnchanged = trimmed === currentName.trim();
  const isBusy = fetcher.state !== "idle";
  const disabled = isBusy || isUnchanged || trimmed === "";
  return (
    <fetcher.Form method="post" className="mt-1 flex flex-col gap-1.5 max-w-sm">
      <input type="hidden" name="intent" value="update-title" />
      <label className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
        <PencilSquareIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        タイトル（編集できます）
        {saved && (
          <span className="inline-flex items-center gap-1 text-emerald-400 normal-case tracking-normal transition-opacity"><CheckCircleIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />保存しました</span>
        )}
      </label>
      <div className="flex items-center gap-2">
        <input
          name="name"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="min-w-0 text-xl sm:text-2xl font-extrabold bg-slate-900/60 border border-slate-600 rounded-lg px-3 py-1.5 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 w-full"
        />
        <button
          type="submit"
          disabled={disabled}
          className="shrink-0 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-600 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors active:scale-[0.98]"
        >
          {isBusy ? "保存中..." : "保存"}
        </button>
      </div>
    </fetcher.Form>
  );
}

function CloseRoomButton() {
  const navigation = useNavigation();
  const submit = useSubmit();
  const confirmDialog = useConfirm();
  const isSubmitting = navigation.state === "submitting";
  // 確認モーダルは非同期なので、既定の送信は止めておき、承諾されたときだけプログラムで送信する。
  const handleClose = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog("スペースを終了しますか？参加者は全員退出します。", { title: "スペースを閉じる", variant: "error", confirmLabel: "終了する" })) {
      submit(form);
    }
  };
  return (
    <Form method="post" onSubmit={handleClose}>
      <input type="hidden" name="intent" value="close-room" />
      <button disabled={isSubmitting} type="submit" className="text-xs bg-rose-600 hover:bg-rose-500 px-3 py-1 rounded text-white font-bold transition-colors">
        {isSubmitting ? "終了中..." : "スペースを閉じる"}
      </button>
    </Form>
  );
}

// 通知音を Web Audio で合成する（音声ファイル不要）。AudioContext は使い回す。
let _audioCtx: AudioContext | null = null;
function playTone({ freqs, gain = 0.12, duration = 0.35, type = "sine" as OscillatorType }: { freqs: number[]; gain?: number; duration?: number; type?: OscillatorType }) {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return;
    if (!_audioCtx) _audioCtx = new Ctor();
    const ctx = _audioCtx!;
    if (ctx.state === "suspended") ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    freqs.forEach((f, i) => osc.frequency.setValueAtTime(f, now + i * 0.1));
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gain, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(g).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  } catch { /* 再生不可でも通知自体は継続 */ }
}

// 画面右上のトースト通知。6秒で自動消滅、×で手動クローズ。右からスライドインする。
function ToastItem({ toast, onDismiss }: { toast: { id: string; message: string; emoji?: string }; onDismiss: (id: string) => void }) {
  const [show, setShow] = React.useState(false);
  React.useEffect(() => {
    setShow(true);
    const timer = setTimeout(() => onDismiss(toast.id), 6000);
    return () => clearTimeout(timer);
  }, [toast.id, onDismiss]);
  return (
    <div className={`flex items-center gap-2 w-max max-w-[90vw] bg-slate-800 border border-indigo-500/50 rounded-lg shadow-lg shadow-black/30 p-3 text-sm text-white transition-all duration-300 ${show ? "translate-x-0 opacity-100" : "translate-x-6 opacity-0"}`}>
      <span className={`${toast.emoji ? "text-2xl animate-bounce" : "text-base"} leading-none shrink-0`}>{toast.emoji ?? "🙋"}</span>
      <p className="flex-1 leading-snug">{toast.message}</p>
      <button type="button" onClick={() => onDismiss(toast.id)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
    </div>
  );
}

function ToastContainer({ toasts, onDismiss }: { toasts: Array<{ id: string; message: string; emoji?: string }>; onDismiss: (id: string) => void }) {
  return (
    <div className="fixed top-4 right-4 z-100 flex flex-col items-end gap-2 max-w-[90vw] pointer-events-none">
      {toasts.map((t) => (
        <div key={t.id} className="pointer-events-auto">
          <ToastItem toast={t} onDismiss={onDismiss} />
        </div>
      ))}
    </div>
  );
}

// 📣 催促モーダル（ホスト向け）。申請者からの催促を画面中央に大きく表示し、
// その場で「承認」「拒否」できる。複数の催促が溜まっている場合は残件数も示す。
function NudgeModal({
  nudge, remaining, onApprove, onDeny, onDismiss,
}: {
  nudge: { userId: string; userName?: string | null; profileImageUrl?: string | null };
  remaining: number;
  onApprove: () => void;
  onDeny: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="fixed inset-0 z-110 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="w-full max-w-md bg-slate-800 border-2 border-amber-500 rounded-2xl shadow-2xl shadow-amber-500/20 p-6 text-center animate-[pulse_1.5s_ease-in-out_infinite]">
        <BellAlertIcon className="w-10 h-10 mx-auto mb-2 text-amber-400" aria-hidden="true" />
        <h2 className="text-lg font-extrabold text-amber-400">入室の催促が届いています</h2>
        <div className="flex items-center justify-center gap-3 mt-4">
          <img src={nudge.profileImageUrl || "/default-avatar.svg"} className="w-12 h-12 rounded-full object-cover border border-slate-600" alt="" />
          <div className="min-w-0 text-left">
            <p className="font-bold wrap-break-word">{nudge.userName || nudge.userId}</p>
            <p className="text-xs text-slate-400">さんが入室を待っています</p>
          </div>
        </div>
        {remaining > 0 && (
          <p className="text-[11px] text-amber-300 mt-3">ほかに {remaining} 件の催促があります</p>
        )}
        <div className="flex gap-3 mt-6">
          <button type="button" onClick={onApprove} className="flex-1 bg-emerald-600 hover:bg-emerald-500 py-3 rounded-xl font-bold transition-colors">承認する</button>
          <button type="button" onClick={onDeny} className="flex-1 bg-rose-800 hover:bg-rose-700 py-3 rounded-xl font-bold transition-colors">拒否する</button>
        </div>
        <button type="button" onClick={onDismiss} className="mt-3 text-xs text-slate-400 hover:text-white">あとで対応する（閉じる）</button>
      </div>
    </div>
  );
}

// 見出しクリックで開閉できるアコーディオン。grid-rows 0fr/1fr で滑らかに伸縮する。
function AccordionPanel({ title, badges, defaultOpen = true, children }: { title: string; badges?: React.ReactNode; defaultOpen?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <div className="border-t border-slate-700 pt-3">
      {/* ヘッダーの当たり判定を上下に広げ(py-2)、一覧との間隔(mb-3)を空けることで、
          折りたたみ操作時にすぐ下の「退出させる」等のボタンを誤って押すのを防ぐ。 */}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="w-full flex items-center justify-between gap-2 -mt-1 mb-3 py-2 rounded hover:bg-slate-700/30 group">
        <h3 className="text-xs font-bold text-slate-400 group-hover:text-slate-200 transition-colors flex items-center">
          {title}
          {badges}
        </h3>
        <svg className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
        <div className="overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

function RoomEventListener({ setMessages, messagesRef, setReactions, setToasts }: any) {
  const room = useRoomContext();
  const chunksRef = React.useRef<Record<string, { sender: string, timestamp: string, parts: string[] }>>({});
  const historyChunksRef = React.useRef<string[]>([]);
  const syncTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);
  // 履歴リクエストは接続後に一度だけ。入退室の自己申告で messages が非空になっても取得がスキップされないよう、
  // メッセージ件数ではなく「要求済みか」で判定する。
  const requestedHistoryRef = React.useRef(false);

  const requestHistory = React.useCallback(() => {
    if (room.localParticipant?.publishData) {
      room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REQUEST_HISTORY' })), { reliable: true });
    }
  }, [room]);

  // 他の参加者が入室したとき、既存メンバー側で低めの控えめな通知音を鳴らす。
  // participantConnected は「自分より後に入室した人」に対してのみ発火するので、入室した本人には鳴らない。
  React.useEffect(() => {
    if (!room) return;
    const onJoin = () => playTone({ freqs: [294], gain: 0.10, duration: 0.5 }); // D4・控えめ
    room.on("participantConnected", onJoin);
    return () => { room.off("participantConnected", onJoin); };
  }, [room]);

  React.useEffect(() => {
    if (!room) return;

    const listener = (payload: Uint8Array, participant?: any) => {
      try {
        const data = JSON.parse(new TextDecoder().decode(payload));

        if (data.type === 'REACTION') {
          // 送信元は dataReceived の participant から特定（無ければペイロードのフォールバック）
          const identity = participant?.identity || data.senderId;
          if (!identity) return;
          setReactions((prev: any) => ({ ...prev, [identity]: data.emoji }));
          setTimeout(() => setReactions((prev: any) => {
            const next = { ...prev };
            delete next[identity];
            return next;
          }), 3000);
          return;
        }

        if (data.type === 'DIRECT_REACTION') {
          // 名指しリアクション：宛先が自分のときだけ、送り主付きのトースト通知を出す。
          const myId = room.localParticipant?.identity;
          if (!data.targetId || data.targetId !== myId) return;
          const senderName = data.senderName || "誰か";
          const id = `dr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          setToasts?.((prev: any[]) => [...prev, { id, message: `${senderName} さんからリアクション`, emoji: data.emoji }]);
          return;
        }

        if (data.type === 'IMAGE_CHUNK') {
          if (data.sender === room.localParticipant?.name) return;
          if (!chunksRef.current[data.id]) {
            chunksRef.current[data.id] = { sender: data.sender, timestamp: data.timestamp, parts: [] };
            setMessages((prev: any[]) => {
              const next = [...prev, { id: data.id, sender: data.sender, timestamp: data.timestamp, isPending: true }].sort(compareMessages);
              messagesRef.current = next;
              return next;
            });
          }
          chunksRef.current[data.id].parts[data.index] = data.chunk;
          if (data.index === data.total - 1) {
            const fullImage = chunksRef.current[data.id].parts.join('');
            setMessages((prev: any[]) => {
              const next = prev.map(m => m.id === data.id ? { ...m, image: fullImage, isPending: false } : m);
              messagesRef.current = next;
              return next;
            });
            delete chunksRef.current[data.id];
          }
          return;
        }

        if (data.type === 'HISTORY_CHUNK') {
          historyChunksRef.current[data.index] = data.chunk;
          if (data.index === data.total - 1) {
            const fullHistory = JSON.parse(historyChunksRef.current.join(''));
            // 全置換すると、履歴取得後～適用の間に増えた自分の発言や、複数人からの
            // 履歴応答で古いスナップショットに巻き戻り、直前のコメントが消える。
            // → id で名寄せマージし（手元の状態を優先して削除/画像確定を保持）、timestamp順に整列。
            setMessages((prev: any[]) => {
              const byId = new Map<any, any>();
              for (const m of fullHistory) byId.set(m.id, m);
              for (const m of prev) byId.set(m.id, m);
              return Array.from(byId.values()).sort(compareMessages);
            });
            historyChunksRef.current = [];
            window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: false } }));
            if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
          }
          return;
        }

        if (data.type === 'CHAT') {
          setMessages((prev: any[]) => {
            const next = [...prev, { id: data.id, sender: data.sender, text: data.text, timestamp: data.timestamp }].sort(compareMessages);
            messagesRef.current = next;
            return next;
          });
        }
        else if (data.type === 'DELETE_CHAT') {
          setMessages((prev: any[]) => {
            const next = prev.map(m => m.id === data.id ? { ...m, text: "削除されました", image: undefined, isDeleted: true } : m);
            messagesRef.current = next;
            return next;
          });
        }
        else if (data.type === 'REQUEST_HISTORY') {
          if (room.localParticipant?.publishData && messagesRef.current.length > 0) {
            const jsonStr = JSON.stringify(messagesRef.current);
            const CHUNK_SIZE = 30000;
            const total = Math.ceil(jsonStr.length / CHUNK_SIZE);
            // 履歴はリクエストした本人にだけ返す。ブロードキャストすると、既存参加者全員の
            // 一覧が他人のスナップショットで上書きされ、直近発言が消える原因になる。
            const requesterId = participant?.identity;
            const opts = requesterId ? { reliable: true as const, destinationIdentities: [requesterId] } : { reliable: true as const };
            for (let i = 0; i < total; i++) {
              room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'HISTORY_CHUNK', index: i, total, chunk: jsonStr.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) })), opts);
            }
          }
        }
      } catch (e) { console.error(e); }
    };

    room.on("dataReceived", listener);

    // 接続完了時に一度だけ履歴をリクエストする（入退室の自己申告で messages が非空になっても取得を飛ばさない）。
    if (room.state === ConnectionState.Connected && !requestedHistoryRef.current) {
      requestedHistoryRef.current = true;
      window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: true } }));
      setTimeout(requestHistory, 1500);
      syncTimeoutRef.current = setTimeout(() => { window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: false } })); }, 5000);
    }

    return () => {
      room.off("dataReceived", listener);
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    };
  }, [room, room.state, setMessages, messagesRef, setReactions, setToasts, requestHistory]);

  return null;
}

// メッセージID。Date.now() だけだと同一ミリ秒で衝突し、id名寄せマージで別発言が1つに潰れて消える。乱数を付与して一意にする。
function makeMsgId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function ChatBox({ messages, setMessages, room, localParticipant, spy }: { messages: any[], setMessages: any, room: any, localParticipant: any, spy?: boolean }) {
  const [text, setText] = React.useState("");
  const [modalImage, setModalImage] = React.useState<string | null>(null);
  const [isSyncing, setIsSyncing] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const myName = localParticipant?.name || "Unknown";

  // URLをリンクに変換するためのヘルパー関数
  const renderTextWithLinks = (text: string) => {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    return text.split(urlRegex).map((part, index) => {
      if (part.match(urlRegex)) {
        return (
          <a
            key={index}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-indigo-300 underline break-all"
          >
            {part}
          </a>
        );
      }
      return part;
    });
  };

  React.useEffect(() => {
    const handler = (e: any) => setIsSyncing(e.detail.syncing);
    window.addEventListener("sync-status", handler);
    return () => window.removeEventListener("sync-status", handler);
  }, []);

  React.useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [messages]);

  const sendChat = () => {
    if (!text.trim() || !room?.localParticipant?.publishData) return;
    const msg = { id: makeMsgId(), sender: myName, text: text, timestamp: new Date().toISOString() };
    setMessages((prev: any) => [...prev, msg].sort(compareMessages));
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'CHAT', ...msg })), { reliable: true });
    setText("");
  };

  // 1枚の画像ファイルをチャンク分割して送信する（ファイル選択・クリップボード貼り付けで共通）。
  const sendImageFile = (file: File) => {
    if (!file || !room?.localParticipant?.publishData) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      const id = makeMsgId();
      const timestamp = new Date().toISOString();
      const CHUNK_SIZE = 8000;
      const total = Math.ceil(base64.length / CHUNK_SIZE);
      setMessages((prev: any) => [...prev, { id, sender: myName, timestamp, isPending: true }].sort(compareMessages));
      for (let i = 0; i < total; i++) {
        const chunk = base64.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'IMAGE_CHUNK', id, index: i, total, chunk, sender: myName, timestamp })), { reliable: true });
      }
      setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, image: base64, isPending: false } : m ));
    };
    reader.readAsDataURL(file);
  };

  const sendImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) sendImageFile(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // クリップボードに画像があれば貼り付けで送信する（複数枚可）。テキストの貼り付けは従来どおり。
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const images = Array.from(items).filter((it) => it.kind === "file" && it.type.startsWith("image/"));
    if (images.length === 0) return; // 画像が無ければ通常のテキスト貼り付けに任せる
    e.preventDefault();
    for (const it of images) {
      const file = it.getAsFile();
      if (file) sendImageFile(file);
    }
  };

  const deleteChat = (id: string) => {
    if (!room?.localParticipant?.publishData) return;
    setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, text: "削除されました", image: undefined, isDeleted: true } : m));
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'DELETE_CHAT', id })), { reliable: true });
  };

  return (
    <div className="bg-slate-900 rounded-lg p-3 border border-slate-700">
      <div ref={scrollRef} className="h-32 overflow-y-auto space-y-2 mb-3 text-xs pr-2 relative">
        {isSyncing ? (
          <div className="h-full flex items-center justify-center text-slate-500 italic animate-pulse">履歴を読み込み中...</div>
        ) : (
          messages.filter((m) => !m.kind || m.kind === "chat").map((m) => (
            <div key={m.id} className="wrap-break-word">
              <span className="text-indigo-400 font-bold">{m.sender === myName ? "自分" : m.sender}:</span>
              {m.isDeleted ? <span className="text-rose-500 ml-1 italic">削除されました</span> : m.isPending ? (
                <span className="text-amber-500 ml-1 italic">画像を受信中...</span>
              ) : (
                <>
                  {m.image ? (
                    <button onClick={() => setModalImage(m.image)} className="text-indigo-300 ml-1 underline">画像を見る</button>
                  ) : (
                    <span className="text-slate-200 ml-1">{renderTextWithLinks(m.text)}</span>
                  )}
                  {m.sender === myName && <button onClick={() => deleteChat(m.id)} className="ml-2 text-[10px] text-slate-500 hover:text-rose-400 underline">削除</button>}
                </>
              )}
              <span className="text-slate-500 text-[10px] ml-1">{m.timestamp ? new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ""}</span>
            </div>
          ))
        )}
      </div>
      {spy ? (
        <p className="inline-flex items-center justify-center gap-1 w-full text-[11px] text-slate-500 italic text-center py-1"><EyeSlashIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />不可視で閲覧中のためチャットは送信できません（受信・閲覧のみ）。</p>
      ) : (
        <div className="flex gap-2">
          <input type="file" accept="image/*" ref={fileInputRef} onChange={sendImage} className="hidden" />
          <button onClick={() => fileInputRef.current?.click()} className="text-slate-400 border border-slate-600 px-2 rounded">+</button>
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sendChat()} onPaste={handlePaste} placeholder="メッセージ...（画像を貼り付けできます）" className="flex-1 bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm outline-none" />
          <button onClick={sendChat} className="bg-indigo-600 px-3 py-1 rounded text-xs font-bold">送信</button>
        </div>
      )}
      {modalImage && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50" onClick={() => setModalImage(null)}>
          <img src={modalImage} className="max-w-[90%] max-h-[90%] object-contain" />
        </div>
      )}
    </div>
  );
}

// リアクションで使う絵文字一覧（全体リアクションと、参加者への名指しリアクションで共有）。
const REACTION_EMOJIS = ['🍑', '🔔', '🐰', '🐭', '🫛', '🍡', '🦷', '🚗', '⭐', '🥖', '🚲', '😡', '😆', '🥺', '🤔', '👏', '❤️', '❓', '💯', '👎', '👍'];

function ReactionController({ setReactions }: { setReactions: any }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const sendReaction = (emoji: string) => {
    setReactions((prev: any) => ({ ...prev, [localParticipant.identity]: emoji }));
    setTimeout(() => setReactions((prev: any) => { const next = { ...prev }; delete next[localParticipant.identity]; return next; }), 3000);
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REACTION', emoji, senderId: localParticipant.identity })), { reliable: true });
  };
  return <div className="flex flex-wrap justify-center gap-2 sm:gap-4">{REACTION_EMOJIS.map((e) => <button key={e} onClick={() => sendReaction(e)} className="text-2xl hover:scale-125 transition-transform bg-slate-800 p-2 rounded-full">{e}</button>)}</div>;
}

function ParticipantList({ reactions, spy }: { reactions: any, spy?: boolean }) {
  const { space } = useLoaderData<typeof loader>();
  const allParticipants = useParticipants();
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  // スパイ（不可視）は自分自身を一覧に出さない（他人には元々見えない）。
  const participants = spy ? allParticipants.filter((p) => p.identity !== localParticipant?.identity) : allParticipants;

  // 名指しリアクションの送信先（アイコンをタップした参加者）。null なら閉じている。
  const [target, setTarget] = React.useState<{ identity: string; name: string } | null>(null);

  // 選んだ絵文字を、対象の参加者にだけ送る（相手側にトースト通知で表示される）。
  const sendDirectReaction = (emoji: string) => {
    if (!target || !room?.localParticipant?.publishData) { setTarget(null); return; }
    const payload = {
      type: 'DIRECT_REACTION',
      emoji,
      targetId: target.identity,
      senderId: localParticipant?.identity,
      senderName: localParticipant?.name || "誰か",
    };
    room.localParticipant.publishData(
      new TextEncoder().encode(JSON.stringify(payload)),
      { reliable: true, destinationIdentities: [target.identity] }
    );
    setTarget(null);
  };

  return (
    <div className="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-3">
      {participants.map((p) => {
        let profileImageUrl = "/default-avatar.svg";
        try { if (p.metadata) profileImageUrl = JSON.parse(p.metadata).profileImageUrl || profileImageUrl; } catch (e) { }
        const isHost = p.identity === space.user.xId;

        return (
          <button
            type="button"
            key={p.sid}
            onClick={spy ? undefined : () => setTarget({ identity: p.identity, name: p.name || "参加者" })}
            title={spy ? (p.name || "参加者") : `${p.name || "参加者"} さんにリアクションを送る`}
            className={`p-2 rounded-xl flex flex-col items-center border transition-colors ${spy ? "cursor-default" : "cursor-pointer"} ${p.isSpeaking ? "bg-slate-800 border-emerald-500" : "bg-slate-800/40 border-slate-700 hover:border-indigo-500 hover:bg-slate-800"}`}
          >
            <div className="relative">
              <img src={profileImageUrl} className="w-12 h-12 rounded-full object-cover" alt="" />

              {/* ホストの王冠 */}
              {isHost && <CheckBadgeIconSolid className="absolute -top-2 -left-2 w-5 h-5 text-amber-400 z-10" aria-label="ホスト" />}

              {/* リアクション */}
              {reactions[p.identity] && <div className="absolute -top-3 -right-3 text-2xl animate-bounce z-20">{reactions[p.identity]}</div>}

              {/* マイク状態 */}
              <div className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-slate-900 ${p.isMicrophoneEnabled ? "bg-emerald-500" : "bg-rose-500"}`} />
            </div>
            <p className="text-[10px] truncate w-full text-center mt-2 font-bold">{p.name}</p>
          </button>
        );
      })}

      {/* 🎉 名指しリアクションのモーダル：絵文字をタップすると対象者にトースト通知が届く */}
      {target && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setTarget(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4 gap-2">
              <h3 className="text-sm font-bold text-slate-200 min-w-0">
                <span className="text-indigo-300 wrap-break-word">{target.name}</span> さんにリアクション
              </h3>
              <button type="button" onClick={() => setTarget(null)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {REACTION_EMOJIS.map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => sendDirectReaction(e)}
                  className="text-2xl bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95"
                >
                  {e}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AudioController() {
  const { localParticipant } = useLocalParticipant();
  const showAlert = useAlert();
  const isMuted = !localParticipant.isMicrophoneEnabled;
  const toggleMic = async () => {
    try { await localParticipant.setMicrophoneEnabled(isMuted); } catch (e) { showAlert("マイクの許可が必要です。", { variant: "error" }); }
  };
  return (
    <button onClick={toggleMic} className={`inline-flex items-center justify-center gap-2 px-6 py-3 rounded-full font-bold text-sm ${isMuted ? "bg-slate-700" : "bg-emerald-500 animate-pulse"}`}>
      <MicrophoneIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
      {isMuted ? "マイクをON" : "話すのをやめる"}
    </button>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && error.status === 404) return <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">部屋が見つかりません</div>;
  if (isRouteErrorResponse(error) && error.status === 403) return <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">{error.data || "入室できません"}</div>;
  return <div className="text-center p-10 text-white">エラーが発生しました。</div>;
}