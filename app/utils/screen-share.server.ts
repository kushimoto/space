// app/utils/screen-share.server.ts
//
// 🖥 画面配信の「枠」の管理。部屋全体で同時に配信できるのは常に1人だけ。
//
// なぜサーバ側で持つのか:
//   トークンの canPublishSources に SCREEN_SHARE を入れるかどうかで、LiveKit サーバが
//   公開を許すか決まる。つまり権限さえ絞っていればクライアントを改造されても2人目は
//   publish できない。従来は「ホストのトークンにだけ入れる」ことでホスト限定を担保して
//   いたが、参加者にも開放するとなると入室後に権限を付け外しする必要がある。
//   → RoomServiceClient.updateParticipant で入室中の権限を差し替える。
//
// 排他の要点:
//   「空いているか確認 → 埋める」を2クエリでやると、同時クリックで両方が空きを見て
//   両方とも通ってしまう。Space.screenSharerId への updateMany を
//   `where: { screenSharerId: null }` 付きで撃ち、**更新件数が1かどうか**で勝敗を決める。
//   これで DB の1行更新が唯一の競合点になる。
//
// 2つの状態（DB の枠 / LiveKit の権限）が食い違うと「枠は持っているのに配信できない」
// 「枠は空いているのに権限が残っている」という直しにくい状態になる。順序を必ず守ること:
//   取得: DB を埋める → 権限を付ける（失敗したら DB を戻す）
//   返却: DB を空ける → 権限を剥がす（剥がし損ねても枠は空くので次の人が取れる）

import { TrackSource } from "livekit-server-sdk";
import { getRoomService } from "./livekit.server";
import { db } from "./db.server";

// 通常時に許可するソース（＝マイクだけ）。createJoinToken の非ホストと同じ内容にすること。
const BASE_SOURCES = [TrackSource.MICROPHONE];
// 枠を持っている間だけ許可するソース。画面の音声（タブ音声）も一緒に許可する。
const SHARING_SOURCES = [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO];

/**
 * 入室中の参加者の publish 権限を差し替える。
 *
 * ⚠️ 権限は**差分ではなく全項目**を送る必要がある（SDK 注記: permissions are updated
 *    atomically）。ここで canPublishData を落とすとチャット・リアクションが送れなくなるので、
 *    通常入室トークンと同じ内容を必ず揃えて渡すこと。
 */
async function setPublishSources(roomId: string, identity: string, sources: TrackSource[]): Promise<void> {
  await getRoomService().updateParticipant(roomId, identity, {
    permission: {
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
      canPublishSources: sources,
      hidden: false,
      recorder: false,
      canUpdateMetadata: false,
      agent: false,
    },
  });
}

/** 権限を剥がし、まだ流れている画面トラックがあれば止める。退室済みでも例外にしない。 */
async function revokeAndStop(roomId: string, identity: string): Promise<void> {
  const svc = getRoomService();
  try {
    await setPublishSources(roomId, identity, BASE_SOURCES);
  } catch {
    // 既に退室している／ルームが無い。枠は呼び出し側で解放済みなので続行してよい。
    return;
  }
  // 権限を剥がせば LiveKit 側でも公開は続けられないが、既存トラックの扱いはサーバ実装に
  // 委ねられる。「権限は無いのに映像だけ残る」を確実に潰すため、残っていれば明示的に止める。
  try {
    const participants = await svc.listParticipants(roomId);
    const p = participants.find((x) => x.identity === identity);
    for (const t of p?.tracks ?? []) {
      if (t.source === TrackSource.SCREEN_SHARE || t.source === TrackSource.SCREEN_SHARE_AUDIO) {
        await svc.mutePublishedTrack(roomId, identity, t.sid, true);
      }
    }
  } catch {
    // 一覧が取れない＝ルームが消えている。止める対象も無い。
  }
}

export type ClaimResult =
  | { ok: true }
  | { ok: false; reason: "ended" }
  | { ok: false; reason: "taken"; holderId: string }
  | { ok: false; reason: "not-connected" };

/**
 * 枠を取って画面配信を許可する。既に自分が持っている場合は権限を張り直すだけ（冪等）。
 * リロード後の再開や、権限だけ落ちたときの復旧もこの経路で回復する。
 */
export async function claimScreenShare(spaceId: string, identity: string): Promise<ClaimResult> {
  const won = await db.space.updateMany({
    where: { id: spaceId, endedAt: null, screenSharerId: null },
    data: { screenSharerId: identity },
  });

  if (won.count === 0) {
    // 取れなかった。終了済みなのか、他人が持っているのか、自分が持っているのかを見分ける。
    const space = await db.space.findUnique({ where: { id: spaceId }, select: { screenSharerId: true, endedAt: true } });
    if (!space || space.endedAt) return { ok: false, reason: "ended" };
    if (space.screenSharerId && space.screenSharerId !== identity) {
      return { ok: false, reason: "taken", holderId: space.screenSharerId };
    }
    // screenSharerId === identity（自分が保持者）。下で権限を張り直す。
  }

  try {
    await setPublishSources(spaceId, identity, SHARING_SOURCES);
  } catch {
    // まだ LiveKit に接続していない／既に退室した。枠だけ埋まって誰も使えない状態を残さない。
    await db.space.updateMany({ where: { id: spaceId, screenSharerId: identity }, data: { screenSharerId: null } });
    return { ok: false, reason: "not-connected" };
  }
  return { ok: true };
}

/**
 * 枠を返す。identity が保持者でなければ何もしない（他人の枠を落とせないようにするため、
 * 強制解除は forceReleaseScreenShare を使う）。
 */
export async function releaseScreenShare(spaceId: string, identity: string): Promise<boolean> {
  const released = await db.space.updateMany({
    where: { id: spaceId, screenSharerId: identity },
    data: { screenSharerId: null },
  });
  if (released.count === 0) return false;
  await revokeAndStop(spaceId, identity);
  return true;
}

/**
 * ホストによる強制解除。今の保持者が誰であっても枠を空ける。
 * 誰が持っていたかを返す（ログ用）。空きだった場合は null。
 */
export async function forceReleaseScreenShare(spaceId: string): Promise<string | null> {
  const space = await db.space.findUnique({ where: { id: spaceId }, select: { screenSharerId: true } });
  const holder = space?.screenSharerId ?? null;
  if (!holder) return null;
  await db.space.updateMany({ where: { id: spaceId, screenSharerId: holder }, data: { screenSharerId: null } });
  await revokeAndStop(spaceId, holder);
  return holder;
}

/**
 * webhook から呼ぶ後始末。退室・トラック公開停止・ルーム終了で枠を空ける。
 *
 * LiveKit への権限操作はしない（対象は既に居ないか、自分で止めている）。DB だけを空けて
 * 「配信者が落ちたのに枠が埋まったまま」を防ぐ。identity 指定時は保持者が一致する場合のみ。
 */
export async function clearScreenShareLock(spaceId: string, identity?: string): Promise<void> {
  await db.space.updateMany({
    where: identity ? { id: spaceId, screenSharerId: identity } : { id: spaceId },
    data: { screenSharerId: null },
  });
}
