import * as React from "react";
import { isRouteErrorResponse, useRouteError, data, redirect, useLoaderData, Link, Form, useRevalidator, useSubmit, useFetcher } from "react-router";
import { getSessionFromRequest } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { logOperation, logRoomEvent, getClientIp } from "~/utils/log.server";
import { claimScreenShare, releaseScreenShare, forceReleaseScreenShare } from "~/utils/screen-share.server";
import { rememberClientIp } from "~/utils/presence.server";
import { getRoomService, createJoinToken, createSpyToken } from "~/utils/livekit.server";
import { LiveKitRoom, RoomAudioRenderer } from "@livekit/components-react";
import {
  SpeakerWaveIcon,
  ArrowLeftIcon,
  StarIcon,
  LinkIcon,
  EyeIcon,
  NoSymbolIcon,
  BellAlertIcon,
} from "@heroicons/react/24/outline";
import { StarIcon as StarIconSolid } from "@heroicons/react/24/solid";
import { useAlert, useConfirm } from "~/components/alert";
import { formatDuration } from "~/utils/message-format";
import { formatJst } from "~/utils/datetime";
import {
  ElapsedTimer,
  SpaceEndedStatus,
  SpacePreview,
  PresenceLog,
  TitleEditor,
  CloseRoomButton,
  ToastItem,
  ToastContainer,
  NudgeModal,
  AccordionPanel,
} from "~/components/space/ui";
import {
  KickHandler,
  SleepReporter,
  ParticipantRegistrar,
  RoomContextWrapper,
  RoomEventListener,
  ReactionController,
  ParticipantList,
  AudioController,
  AdminPresenceBanner,
  BgmController,
  BgmSync,
  BgmIndicator,
  ScreenShareController,
  ScreenShareIndicator,
  ScreenShareView,
  useReactions,
  StartListeningButton,
  AudioPlaybackGuard,
  BackgroundListeningKeeper,
  ConnectionWatcher,
} from "~/components/space/live";
import { ADMIN_IDENTITY_PREFIX, ADMIN_DISPLAY_NAME, isAdminIdentity } from "~/utils/participants";
import { PRE_JOIN_NOTICE } from "~/content/legal";
import { SuspendedNotice } from "~/components/suspended-notice";
import { getSuspensionByXId } from "~/utils/account.server";
import { playTone, stopBackgroundKeepAlive, isBgmTrackId, DEFAULT_BGM_TRACK, type BgmTrackId } from "~/components/space/audio";

// DB の文字列を既知のトラックIDへ丸める（不明値は既定曲に落とす）。
function toBgmTrackId(v: unknown): BgmTrackId {
  return isBgmTrackId(v) ? v : DEFAULT_BGM_TRACK;
}
import type { Route } from "./+types/spaces.$id";
import { Avatar } from "~/components/avatar";

// --- Loader ---
export async function loader({ request, params }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");
  const { id: spaceId } = params;

  // 👁 管理者の確認入室（?spy=1）。聴取専用で入る（X連携不要）。参加者一覧に表示され全員に通知される。
  const isSpy = session.get("isAdmin") === true && new URL(request.url).searchParams.get("spy") === "1";

  // "/spaces/new" は実在するスペースではなく（過去の作成画面の名残）、
  // ここに来ると 404「部屋が見つかりません」になってしまう。一覧へ寄せる。
  if (spaceId === "new") return redirect("/spaces");

  // 🔓 未認証（ログインしていない人・OGP クローラー）には「概要」までを返す。
  //
  //   出すもの: タイトル / ホスト / 開催中か / いま何人いるか。
  //   出さないもの: LiveKit トークン・チャット・参加者一覧・入退室記録・参加申請。
  //   URL を知っているだけの相手に**参加者の存在**を晒さないための線引きで、`isListed`
  //   （一覧に載せるか）とは別の話。非公開スペースでも概要は返す＝OGP カードと同じ扱い。
  //
  //   ⚠️ ここでは必ず明示 `select` を使うこと。認証済み経路と同じ `include: { accessRequests: true }`
  //     を流用すると、申請者の X ID・名前が未認証のクライアントへそのまま渡る。
  //
  //   🕷️ クローラーも同じ経路でよい（必要なのは <head> の OG タグだけで、payload は共通で足りる）。
  if (!xUser && !isSpy) {
    const space = await db.space.findUnique({
      where: { id: spaceId },
      select: {
        id: true, name: true, endedAt: true, createdAt: true, totalParticipants: true,
        user: { select: { name: true, username: true, profileImageUrl: true } },
      },
    });
    if (!space) throw data("スペースが見つかりません", { status: 404 });

    // 🏁 終了済みは認証済みと同じステータス画面。元から公開してよい情報しか含まない
    //   （ホスト・タイトル・配信時間・合計参加人数。参加者個人には触れない）。
    if (space.endedAt) {
      const durationSec = Math.max(0, Math.floor((space.endedAt.getTime() - space.createdAt.getTime()) / 1000));
      return {
        preview: false as const, suspended: false as const, ended: true as const, space,
        durationSec, totalParticipants: space.totalParticipants, endedAtLabel: formatJst(space.endedAt), url: request.url,
      };
    }

    // いま何人いるか（管理者の確認入室は数えない＝参加者一覧の扱いと揃える）。
    // LiveKit が落ちていても概要は出したいので、失敗は null に倒して人数を出さないだけにする。
    let liveCount: number | null = null;
    try {
      const participants = await getRoomService().listParticipants(spaceId);
      liveCount = participants.filter((p) => !isAdminIdentity(p.identity)).length;
    } catch {
      liveCount = null;
    }

    return { preview: true as const, suspended: false as const, ended: false as const, space, liveCount, url: request.url };
  }

  // 🚫 凍結アカウントは入室できない（ホスト・参加者いずれの立場でも。§3.7）。
  //   管理者の確認入室（isSpy）は X アカウントを持たないので対象外。
  if (!isSpy) {
    const suspension = await getSuspensionByXId(xUser!.xId);
    if (suspension?.suspendedAt) {
      return { preview: false as const, ended: false as const, suspended: true as const, suspendedReason: suspension.suspendedReason };
    }
  }

  const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true, accessRequests: true } });
  if (!space) throw data("スペースが見つかりません", { status: 404 });

  // 🏁 終了済みスペース：入室処理やトークン発行は行わず、ステータス表示用の情報だけを返す。
  //   （終了後もURLでホスト・タイトル・配信時間・合計参加人数を確認できる）
  if (space.endedAt) {
    const durationSec = Math.max(0, Math.floor((space.endedAt.getTime() - space.createdAt.getTime()) / 1000));
    // 終了時刻は JST 固定で整形しておく（クライアント整形だとSSRとハイドレーション不一致になるため）。
    const endedAtLabel = formatJst(space.endedAt);
    return { preview: false as const, suspended: false as const, ended: true as const, space, durationSec, totalParticipants: space.totalParticipants, endedAtLabel, url: request.url };
  }

  // 🙂 カスタム絵文字一覧（チャットで :name: を画像に展開するための対応表）。
  //   src の ?v= は更新日時によるキャッシュバスター（/emoji/:name は immutable 配信）。
  //   取得失敗でも入室はブロックしない（絵文字は表示上の飾りにすぎない）。
  let customEmojis: Array<{ name: string; src: string }> = [];
  try {
    const rows = await db.customEmoji.findMany({ select: { name: true, updatedAt: true }, orderBy: { name: "asc" } });
    customEmojis = rows.map((e) => ({ name: e.name, src: `/emoji/${e.name}?v=${e.updatedAt.getTime()}` }));
  } catch (e) {
    console.error("[customEmoji] 取得に失敗（入室は継続）", e);
  }

  // 入退室記録（表示用）。LiveKit webhook が確定・保存した権威データを読む。
  //   自己申告ではないため、リロード/瞬断はサーバ側デバウンスで既に間引かれている。
  const presenceEvents = await db.spacePresenceEvent.findMany({
    where: { spaceId },
    orderBy: { at: "asc" },
    take: 200,
    select: { id: true, kind: true, name: true, profileImageUrl: true, at: true },
  });

  // 👁 管理者の確認入室: 承認制などを一切通さず、聴取専用トークンを発行する。
  //   canPublish:false=発話不可 / canSubscribe:true=音声を聞ける（hidden は付けない＝参加者から見える）
  //   canPublishData:true はチャット履歴同期(REQUEST_HISTORY 送信)のためだけに付与（送信UIは全て隠す）。
  if (isSpy) {
    const adminId = (session.get("adminId") as string) || "unknown";
    const spyUser = { xId: `${ADMIN_IDENTITY_PREFIX}${adminId}`, name: ADMIN_DISPLAY_NAME, username: "admin", profileImageUrl: "" };
    const token = await createSpyToken({ roomId: spaceId, identity: spyUser.xId, name: spyUser.name });
    return {
      preview: false as const, suspended: false as const, ended: false as const, space, livekitUrl: process.env.LIVEKIT_WS_URL!, token,
      currentUser: spyUser, myAccess: undefined, url: request.url, isFollowingHost: false, requiresApproval: false, isSpy: true as const, presenceEvents, customEmojis,
      // 🎵 BGM 状態（サーバが唯一の真実）。serverNowMs はクライアント時計の補正（再生位置の同期）に使う。
      bgmStartedAtMs: space.bgmStartedAt?.getTime() ?? null, bgmTrackId: toBgmTrackId(space.bgmTrack), serverNowMs: Date.now(),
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

  return {
    preview: false as const, suspended: false as const, ended: false as const, space, livekitUrl: process.env.LIVEKIT_WS_URL!, token, currentUser: xUser, myAccess, url: request.url, isFollowingHost, requiresApproval, isSpy: false as const, presenceEvents, customEmojis,
    // 🎵 BGM 状態（サーバが唯一の真実）。serverNowMs はクライアント時計の補正（再生位置の同期）に使う。
    bgmStartedAtMs: space.bgmStartedAt?.getTime() ?? null, bgmTrackId: toBgmTrackId(space.bgmTrack), serverNowMs: Date.now(),
  };
}

// 🔗 リンク共有時のOGP（ホストのアイコン画像＋スペースタイトル）
export function meta({ loaderData }: Route.MetaArgs) {
  // 凍結ガードで抜けた場合は space を持たないため、既定タイトルのみ返す。
  if (!loaderData || loaderData.suspended) return [{ title: "Spaces" }];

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
  const session = await getSessionFromRequest(request);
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

  // 🎵 BGM の開始/停止。状態はサーバ（Space.bgmStartedAt）が唯一の真実として持ち、
  //   各クライアントは loader の再検証（約5秒周期）で追従する（BgmSync 参照）。
  //   ここが持つのは「ホストが流しているか」という意思だけ。会話中の中断は各端末が手元で
  //   行い（useBgmSuspended）サーバへは送らないので、開始・停止ともホスト専用でよい。
  //   ※ かつては「誰かが話し始めたら自動 OFF」を話者の端末がここへ反映していたため参加者にも
  //     停止を許していたが、それでは全員がミュートに戻っても再開できないので手元の中断へ移した。
  if (intent === "bgm-start" || intent === "bgm-stop") {
    const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
    if (!space) return data({ error: "スペースが見つかりません" }, { status: 404 });
    if (space.endedAt) return data({ error: "終了済みのスペースです" }, { status: 400 });
    const isHost = space.user.xId === xUser.xId;
    if (!isHost) return data({ error: "ホストのみ操作できます" }, { status: 403 });
    if (intent === "bgm-start") {
      const track = toBgmTrackId(formData.get("track"));
      await db.space.update({ where: { id: spaceId }, data: { bgmStartedAt: new Date(), bgmTrack: track } });
    } else {
      await db.space.update({ where: { id: spaceId }, data: { bgmStartedAt: null } });
    }
    return null;
  }

  // 🖥 画面配信の枠の取得／返却。部屋全体で同時に1人だけ。
  //
  //   claim  : 枠を取り、LiveKit の publish 権限に SCREEN_SHARE を足す。これを通らないと
  //            クライアントが何をしても LiveKit 側で公開が拒否される（＝ここが唯一の入口）。
  //   release: 自分の枠を返す。ホストは userId 指定で他人の枠を強制解除できる。
  //
  //   ⚠️ 入室できない相手には枠を渡さない。DENIED / 承認待ちの人が枠だけ取って他の人を
  //     締め出せてしまうため、入室可否を loader と同じ条件で確かめてから claim する。
  if (intent === "claim-screen-share" || intent === "release-screen-share") {
    const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
    if (!space) return data({ error: "スペースが見つかりません" }, { status: 404 });
    if (space.endedAt) return data({ error: "終了済みのスペースです" }, { status: 400 });
    const isHost = space.user.xId === xUser.xId;

    if (intent === "release-screen-share") {
      // ホストは配信者を指定して強制解除できる。指定なしは「自分の枠を返す」。
      const targetId = formData.get("userId");
      if (typeof targetId === "string" && targetId && targetId !== xUser.xId) {
        if (!isHost) return data({ error: "ホストのみ操作できます" }, { status: 403 });
        const holder = await forceReleaseScreenShare(spaceId);
        if (holder) logRoomEvent({ action: "space.screen-share-force-release", spaceId, identity: holder });
        return { ok: true, intent: "release-screen-share" as const };
      }
      await releaseScreenShare(spaceId, xUser.xId);
      logRoomEvent({ action: "space.screen-share-release", spaceId, identity: xUser.xId, username: xUser.username, name: xUser.name });
      return { ok: true, intent: "release-screen-share" as const };
    }

    // 入室できている非ホストは必ず APPROVED になっている（承認制 OFF でフォロー済みの人は
    // loader が APPROVED へ昇格させる）。よって APPROVED 以外は入室していない＝枠を渡さない。
    if (!isHost) {
      const access = await db.spaceAccess.findUnique({ where: { spaceId_userId: { spaceId, userId: xUser.xId } } });
      if (access?.status !== "APPROVED") return data({ error: "入室が許可されていません" }, { status: 403 });
    }

    const result = await claimScreenShare(spaceId, xUser.xId);
    if (!result.ok) {
      const message =
        result.reason === "taken" ? "ほかの人が画面を配信中です"
        : result.reason === "ended" ? "終了済みのスペースです"
        : "配信を開始できませんでした。入室し直してからもう一度お試しください。";
      return data({ error: message }, { status: result.reason === "taken" ? 409 : 400 });
    }
    logRoomEvent({ action: "space.screen-share-claim", spaceId, identity: xUser.xId, username: xUser.username, name: xUser.name });
    return { ok: true, intent: "claim-screen-share" as const };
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

// --- Main Component ---
// ここでは「OGPクローラー」「終了済み(ステータス)」「開催中(ライブ)」を別コンポーネントに分岐する。
// こうすることで、開催中→終了への切り替わり時も同一コンポーネント内で Hooks の数が変わらず安全。
export default function SpaceDetail() {
  const loaderData = useLoaderData<typeof loader>();

  // 🚫 凍結アカウント（§3.7）
  if (loaderData.suspended) return <SuspendedNotice reason={loaderData.suspendedReason} />;

  // 🔓 未認証（＋OGPクローラー）向けの概要画面。クローラーに必要なのは <head> の OG タグだけだが、
  //   人間にはそのまま参加導線として使える画面を出す。
  if (loaderData.preview) {
    return <SpacePreview space={loaderData.space} liveCount={loaderData.liveCount} />;
  }

  // 🏁 終了済みスペースはステータス画面を表示
  if (loaderData.ended) {
    return <SpaceEndedStatus space={loaderData.space} durationSec={loaderData.durationSec} totalParticipants={loaderData.totalParticipants} endedAtLabel={loaderData.endedAtLabel} />;
  }

  return <SpaceLive />;
}

// ⚠️ Room オプションに webAudioMix（WebAudio 経由の音声ミックス）を入れてはいけない。
// 一度ブースト用に有効化したところ、マイクON参加者のスピーカー出力が Chrome の
// エコーキャンセラ（AEC）の参照から外れ（AEC は media 要素の再生音しか見ない）、
// 全員にエコーが返る事案が起きた。音量調整はすべて audio 要素の volume で行う
// （live.tsx の useSpeakerVolumes。上限は要素の volume と同じ 100%）。

function SpaceLive() {
  const loaderData = useLoaderData<typeof loader>();
  // 親（SpaceDetail）で分岐済み。ここでの絞り込みは型のためで、実際には常に false。
  if (loaderData.suspended || loaderData.preview || loaderData.ended) return null;

  const { space, livekitUrl, token, currentUser, myAccess, isFollowingHost, requiresApproval, isSpy, presenceEvents, customEmojis } = loaderData;

  // LiveKitのトークンはクライアント側で固定する。
  // loaderは5秒ごとの revalidate 都度に新しいJWT(iat/expが異なる=文字列が変わる)を発行するため、
  // これをそのまま LiveKitRoom に渡すと token 変化のたびに再接続が走り、
  // "disconnected" → KickHandler で /spaces に飛ばされる（＝勝手に退出させられる）。
  // 参加者リストも安定せずアイコン・ニックネームが消える。
  // 同一identityのJWTは有効期限内は使い回せるので、最初に得た有効トークンを固定する。
  const tokenRef = React.useRef<string | undefined>(undefined);
  if (token && !tokenRef.current) tokenRef.current = token;
  const stableToken = tokenRef.current;

  // リアクションの表示と自動消去（連打時のタイマー競合対策込み）はフックに集約。
  const { reactions, showReaction } = useReactions();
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

  // LiveKit 切断時の扱い。切断理由（終了 or 強制退出/回線断）はデータメッセージのタイミングに
  // 頼らず、サーバ状態の再検証で判定する。
  //  - ホストが閉じた場合: サーバで endedAt が確定 → 再検証で loaderData.ended=true になり、
  //    親(SpaceDetail)がステータス画面へ差し替える（このコンポーネントはアンマウントされる）。
  //  - 強制退出: 上の effect が退出モーダルを表示する（kickNotifiedRef）。
  //    モーダルの「一覧へ戻る」で /spaces へ遷移させる。
  //  - それ以外（回線断など）: この画面のまま再接続する。
  //    ⚠️ かつては一覧へ飛ばしていたが、スマホをスリープさせると LiveKit の再接続が尽きて
  //       "disconnected" になることがあり、起こしたときには部屋から出ている＝音が聞こえない
  //       状態になっていた。回線断は退出ではないので、部屋に留まって繋ぎ直す。
  //  - reconnect.nonce は LiveKitRoom の key に混ぜてあり、増やすと Room を作り直して再接続する。
  const [reconnect, setReconnect] = React.useState({ nonce: 0, lost: false, tries: 0 });
  const disconnectedRef = React.useRef(false);
  const handleRoomDisconnected = React.useCallback(() => {
    if (disconnectedRef.current) return;
    disconnectedRef.current = true;
    revalidator.revalidate();
  }, [revalidator]);
  React.useEffect(() => {
    if (!disconnectedRef.current || revalidator.state !== "idle" || kickNotifiedRef.current) return;
    setReconnect((r) => (r.lost ? r : { ...r, lost: true }));
  }, [revalidator.state]);

  // 再接続の実行。固定していた JWT は期限切れの可能性があるので、最新の loader 値へ差し替える。
  const retryConnect = React.useCallback(() => {
    disconnectedRef.current = false;
    if (token) tokenRef.current = token;
    setReconnect((r) => ({ nonce: r.nonce + 1, lost: false, tries: r.tries + 1 }));
  }, [token]);

  // 自動リトライは3回まで（2秒間隔）。画面が消えている間は試さず、復帰したときに再開する
  // （バックグラウンドでは connect が通らないことが多く、回数だけ無駄に使う）。
  React.useEffect(() => {
    if (!reconnect.lost || reconnect.tries >= 3) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer || document.visibilityState !== "visible") return;
      timer = setTimeout(retryConnect, 2000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [reconnect.lost, reconnect.tries, retryConnect]);

  // 繋がったら自動リトライの回数を戻す（次に切れたときも自動で3回試せるように）。
  // 現在繋がっているかは onError の判定にも使うので ref にも控える。
  const connectedRef = React.useRef(false);
  const handleConnectedChange = React.useCallback((connected: boolean) => {
    connectedRef.current = connected;
    if (!connected) return;
    setReconnect((r) => (r.tries === 0 && !r.lost ? r : { ...r, tries: 0, lost: false }));
  }, []);

  // 接続の「試行そのもの」が失敗したとき（回線が戻っていない・JWT 期限切れなど）。
  // useLiveKitRoom は room.connect() の reject を onError でしか知らせず、繋がる前の失敗では
  // "disconnected" イベントが流れない。これを拾わないと lost が false のままになり、
  // 自動リトライの連鎖が1回で止まって告知バナーも消える＝無音のまま復帰手段が無くなる。
  // onError はトラック公開の失敗でも呼ばれるため、接続できているときは無視する。
  const handleRoomError = React.useCallback(() => {
    if (connectedRef.current || kickNotifiedRef.current) return;
    setReconnect((r) => (r.lost ? r : { ...r, lost: true }));
  }, []);

  // 📱 バックグラウンド聴取のキープアライブの後片付け。LiveKitRoom の内側ではなくここで止めるのは、
  // 再接続で key を進めるとサブツリーが作り直されるため（内側で止めると再接続の度にキープアライブが
  // 消え、開始はユーザー操作の中だけなので張り直せない）。この画面を離れるときだけ止めたい。
  React.useEffect(() => () => stopBackgroundKeepAlive(), []);

  // 復帰時（スリープ明け・タブ切り替え）は 5 秒周期の再検証を待たずに状態を取り直す。
  // バックグラウンドでは setInterval が間引かれるため、戻った直後の表示が古いままになる。
  React.useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") revalidator.revalidate(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [revalidator]);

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
      <div className="min-h-screen flex items-center justify-center bg-slate-900 text-white p-4">
        <div className="w-full max-w-sm text-center space-y-4 p-2 sm:p-6">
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
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <Link to={isSpy ? "/admin" : "/spaces"} className="inline-flex items-center gap-1 shrink-0 text-slate-400 hover:text-indigo-400"><ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />{isSpy ? "管理画面" : "一覧"}</Link>
          {/* ⏱ 経過時間（開催開始からの経過）を画面上部に表示 */}
          <ElapsedTimer startedAt={space.createdAt} />
          {isSpy ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-3 py-1 rounded-full border border-amber-700 bg-amber-900/40 text-amber-200"><EyeIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />管理者として確認中</span>
          ) : (
            <div className="flex items-center gap-2 min-w-0 bg-slate-850 px-3 py-1 rounded-full border border-slate-700">
              <span className="text-slate-400 truncate">@{currentUser.username}</span>
              <Form method="post" action="/auth/signout" className="shrink-0"><button type="submit" className="text-rose-400 text-xs">退出</button></Form>
            </div>
          )}
        </div>

        {isSpy && (
          <div className="flex items-start gap-2 bg-indigo-950/40 border border-indigo-800/60 text-indigo-200 text-xs rounded-lg px-4 py-3">
            <EyeIcon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>管理者として<strong className="mx-1">聴取専用</strong>で確認しています。<strong className="mx-1">あなたの入室は参加者全員に通知されています</strong>（参加者一覧に表示され、入退室記録にも残ります）。参加人数には数えられず、発言・チャット・リアクションは送れません。</span>
          </div>
        )}

        {/* 🖥 dynacast＝誰も見ていない simulcast の段の送出を止めさせる（映像だけの仕組みで音声には無関係）。
            画面配信は3段（540p/720p/1080p）流しているので、これが無いとホストは常に全段ぶんを
            上げ続けることになる。視聴者が全員原寸で見ているなら下の段は止まる。
            ⚠️ options はインラインで良い。useLiveKitRoom の依存は JSON.stringify した文字列なので、
               毎回の再生成にはならない（オブジェクトの同一性では比較されない）。
            ⚠️ adaptiveStream は入れないこと。表示サイズで勝手に段を落とす仕組みで、画面配信は
               小さい枠でも文字を読ませたいので有害。 */}
        <LiveKitRoom key={`${isAuthorized ? "authorized" : "unauthorized"}-${reconnect.nonce}`} options={{ dynacast: true }} video={false} audio={false} token={stableToken} serverUrl={livekitUrl} connect={!!stableToken && isAuthorized} onError={handleRoomError} className="bg-slate-800/60 border border-slate-700 rounded-xl p-4 sm:p-6 flex flex-col">
          {/* 🔈 入室オーバーレイ（fixed なので置き場所による見た目の差はない）。
              LiveKitRoom の内側に置くのは、「音声を聞く」クリックの中で room.startAudio() を
              呼ぶため（自動再生ブロックの解錠はユーザー操作の中で行うのが最も確実）。 */}
          {!isAudioStarted && (
            <div className="fixed inset-0 bg-slate-900/90 z-50 flex items-center justify-center p-6 text-center">
              <div className="bg-slate-800 p-6 sm:p-8 rounded-2xl border border-slate-700 shadow-2xl w-full max-w-md">
                <h2 className="text-xl font-bold mb-4">準備完了</h2>

                {/* 📜 入室前の告知。ゲストは登録時の同意チェックを通らないため、
                    規約の要点（記録の禁止・運営者の確認入室）に触れる確実な機会をここで作る。 */}
                <div className="text-left text-xs text-slate-300 leading-relaxed bg-slate-900/60 border border-slate-700 rounded-lg p-3 mb-5 space-y-1.5">
                  <p className="flex items-start gap-1.5">
                    <NoSymbolIcon className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" aria-hidden="true" />
                    <span>{PRE_JOIN_NOTICE.recording}</span>
                  </p>
                  <p className="flex items-start gap-1.5">
                    <EyeIcon className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" aria-hidden="true" />
                    <span>{PRE_JOIN_NOTICE.monitoring}</span>
                  </p>
                  <p className="text-[11px] text-slate-500 pt-1 border-t border-slate-700/70">
                    <Link to="/terms" target="_blank" rel="noopener noreferrer" className="text-indigo-400 hover:underline">利用規約</Link>
                    {" ・ "}
                    <Link to="/privacy" target="_blank" rel="noopener noreferrer" className="text-indigo-400 hover:underline">プライバシーポリシー</Link>
                    <span className="block mt-0.5">{PRE_JOIN_NOTICE.consent}</span>
                  </p>
                </div>

                <StartListeningButton onStarted={() => setIsAudioStarted(true)} title={space.name} />
              </div>
            </div>
          )}
          {/* 🔇 再生ブロック時の復帰導線（開始後に無音へ落ちた場合のみ表示） */}
          <AudioPlaybackGuard started={isAudioStarted} />
          {/* 📱 スリープ・バックグラウンド聴取対策（セッション種別の追従・復帰時の鳴らし直し・後片付け） */}
          <BackgroundListeningKeeper />
          <KickHandler onDisconnected={handleRoomDisconnected} />
          {/* 😴 画面から離れたら全員の一覧に💤を出す（接続が生きている間だけ） */}
          <SleepReporter />
          <ConnectionWatcher onConnectedChange={handleConnectedChange} />

          {/* 🔌 回線断の告知。自動で繋ぎ直し、3回失敗したら手動ボタンに切り替える。
              退出（一覧へ遷移）はしない：スリープ明けにこの画面へ戻れば音が復帰する。 */}
          {reconnect.lost && (
            <div role="status" className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-amber-950/90 border border-amber-700 text-amber-100 text-xs font-bold px-4 py-3 rounded-full shadow-2xl">
              {reconnect.tries >= 3 ? (
                <>
                  <span>接続が切れました</span>
                  <button type="button" onClick={retryConnect} className="bg-amber-600 hover:bg-amber-500 text-white px-3 py-1.5 rounded-full transition-colors">再接続する</button>
                </>
              ) : (
                <span className="animate-pulse">接続が切れました。再接続しています…</span>
              )}
            </div>
          )}
          {/* 管理者は参加者として記録しない（合計参加人数に計上しない） */}
          {!isSpy && <ParticipantRegistrar />}
          <RoomEventListener setMessages={setMessages} messagesRef={messagesRef} showReaction={showReaction} setToasts={setToasts} />
          {/* 🎵 BGM：サーバ状態（bgmStartedAt）への追従。全参加者（管理者の確認入室も含む）に置く */}
          <BgmSync startedAtMs={loaderData.bgmStartedAtMs} serverNowMs={loaderData.serverNowMs} trackId={loaderData.bgmTrackId} />

          {/* 👁 管理者が確認のため入室しているとき、全参加者へ明示的に知らせる */}
          <AdminPresenceBanner />

          <div className="flex flex-col gap-4 mb-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-start">
              <div className="flex-1 min-w-0">
                {/* LIVE・BGM・画面配信のバッジ。狭い画面で3つ並ぶと収まらないので折り返す。 */}
                <span className="inline-flex flex-wrap items-center gap-1.5 max-w-full">
                  <span className="shrink-0 text-[10px] font-bold uppercase text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">● LIVE</span>
                  {/* 🎵 BGM再生中の表示（ホスト以外の参加者もここで気付ける） */}
                  <BgmIndicator startedAtMs={loaderData.bgmStartedAtMs} trackId={loaderData.bgmTrackId} />
                  {/* 🖥 画面配信中の表示（映像を畳んでいても気付ける） */}
                  <ScreenShareIndicator />
                </span>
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
              {/* 共有系（安全な操作）。管理者の確認入室時は共有導線を出さない（?spy=1 付きURL流出も防ぐ）。 */}
              {!isSpy && (
              <div className="flex flex-wrap gap-2 shrink-0 sm:justify-end sm:max-w-[60%]">
                <button
                  onClick={() => { navigator.clipboard.writeText(window.location.href); showAlert("URLをコピーしました", { variant: "success" }); }}
                  className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 text-xs bg-slate-700 hover:bg-slate-600 px-3 py-2 rounded-lg text-white font-bold transition-colors"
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
                    className="flex-1 sm:flex-none text-xs bg-black hover:bg-slate-800 border border-slate-600 px-3 py-2 rounded-lg text-white font-bold transition-colors"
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
                
                {/* 🎵 BGM（ホストのみ操作可能／全参加者の端末で鳴る） */}
                <div className="border-t border-slate-700 pt-3">
                  <BgmController startedAtMs={loaderData.bgmStartedAtMs} trackId={loaderData.bgmTrackId} />
                </div>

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
                    <div key={req.userId} className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 text-sm mb-2 p-2 bg-slate-700/30 rounded">
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar src={req.profileImageUrl} className="w-6 h-6 rounded-full shrink-0" />
                        <span className="truncate">{req.userName || req.userId}</span>
                        <span className={`shrink-0 text-[9px] px-1.5 rounded ${req.status === 'APPROVED' ? 'bg-emerald-900 text-emerald-300' : req.status === 'DENIED' ? 'bg-rose-900 text-rose-300' : 'bg-amber-900 text-amber-300'}`}>
                          {req.status === 'APPROVED' ? '承認済み' : req.status === 'DENIED' ? '拒否' : '申請中'}
                        </span>
                      </div>
                      <fetcher.Form method="post" className="shrink-0 self-end sm:self-auto">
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
          
          {/* 🖥 画面配信（誰かが流しているときだけ現れる）。参加者一覧より上＝この画面の主役の位置に置く。 */}
          <ScreenShareView />

          {/* 🖥 画面配信の操作（ホスト限定ではなく参加者全員に出す。枠は部屋で1つ）。
              管理者の確認入室は聴取専用なので出さない（トークンに publish 権限が無く、
              枠を取っても配信できないため、押せるボタンを見せるほうが不親切になる）。 */}
          {!isSpy && (
            <div className="mb-6 bg-slate-800 p-4 rounded-lg border border-slate-700">
              <ScreenShareController isHost={currentUser.xId === space.user.xId} />
            </div>
          )}

          <div className="flex-1"><h2 className="text-sm font-semibold text-slate-300 mb-4">参加者</h2><ParticipantList reactions={reactions} spy={isSpy} space={space} /></div>

          <div className="mt-4 border-t border-slate-700 py-3">
            <div className="flex justify-center items-center gap-4">
              {/* 管理者は発話不可（マイク非表示）。音声再生のみ行う。 */}
              {isSpy ? (
                <span className="inline-flex items-center gap-2 text-sm text-amber-300"><SpeakerWaveIcon className="w-5 h-5 shrink-0" aria-hidden="true" />聴取中（管理者・参加者に通知済み）</span>
              ) : (
                <AudioController />
              )}
              {isAudioStarted && <RoomAudioRenderer />}
            </div>
          </div>
          <div className="pt-4 border-t border-slate-700 flex flex-col gap-4">
            {!isSpy && <ReactionController showReaction={showReaction} />}
            <RoomContextWrapper setMessages={setMessages} messages={messages} spy={isSpy} customEmojis={customEmojis} />
            {/* チャットの下：入退室記録（LiveKit webhook が確定した DB データを loader 経由で描画）。 */}
            <PresenceLog events={presenceEvents} />
          </div>
        </LiveKitRoom>
      </div>
    </div>
  );
}


export function ErrorBoundary() {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && error.status === 404) return <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">部屋が見つかりません</div>;
  if (isRouteErrorResponse(error) && error.status === 403) return <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">{error.data || "入室できません"}</div>;
  return <div className="text-center p-10 text-white">エラーが発生しました。</div>;
}