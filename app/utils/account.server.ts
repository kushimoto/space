// app/utils/account.server.ts
//
// アカウントの凍結・解除・削除。管理者（/admin）と本人（/account の退会）で共通して使う。
//
// 削除の後始末をここに集約するのが要点。User の削除で Space / XFollowing は
// onDelete: Cascade で消えるが、NotifyFollow と PushSubscription は xId 文字列で
// 紐づく（FK ではない）ため手動で掃除しないと孤児レコードが残る。
// 呼び出し側ごとに書くと片方だけ直し忘れるので、必ずこの関数を通す。

import { db } from "~/utils/db.server";
import { getRoomService } from "~/utils/livekit.server";
import { logSystem } from "~/utils/log.server";

/** 凍結判定に必要な最小情報。 */
export type SuspensionState = { suspendedAt: Date | null; suspendedReason: string | null } | null;

/**
 * X の ID から凍結状態を引く。ゲスト（ホスト未登録）は該当行が無いので null＝非凍結。
 * スペースの入室ガードなど、userId ではなく xUser しか無い場面で使う。
 */
export async function getSuspensionByXId(xId: string | null | undefined): Promise<SuspensionState> {
  if (!xId) return null;
  const user = await db.user.findUnique({
    where: { xId },
    select: { suspendedAt: true, suspendedReason: true },
  });
  if (!user?.suspendedAt) return null;
  return user;
}

/**
 * 凍結する。凍結と同時に、そのユーザーが開催中のスペースを強制終了する
 * （凍結したのに配信が続く状態を作らないため）。
 * 終了処理は close-room と同じ順序：先に endedAt を確定してから LiveKit ルームを削除する。
 */
export async function suspendUser(userId: string, reason: string | null): Promise<{ endedSpaceIds: string[] }> {
  const activeSpaces = await db.space.findMany({ where: { userId, endedAt: null }, select: { id: true } });

  await db.user.update({
    where: { id: userId },
    data: { suspendedAt: new Date(), suspendedReason: reason?.trim() || null },
  });

  const endedSpaceIds: string[] = [];
  for (const space of activeSpaces) {
    const total = await db.spaceParticipant.count({ where: { spaceId: space.id } });
    await db.space.update({ where: { id: space.id }, data: { endedAt: new Date(), totalParticipants: total } });
    try {
      await getRoomService().deleteRoom(space.id);
    } catch (e) {
      // 既にルームが無い場合など。DB 側は終了済みになっているので処理は続行する。
      logSystem({ level: "warn", event: "admin.suspend.room-delete-failed", error: e, detail: { spaceId: space.id } });
    }
    endedSpaceIds.push(space.id);
  }

  return { endedSpaceIds };
}

/** 凍結を解除する。終了させたスペースは復活しない（作り直してもらう）。 */
export async function unsuspendUser(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { suspendedAt: null, suspendedReason: null } });
}

/**
 * アカウントを削除する。
 *   - Space / XFollowing … User の削除に伴い Cascade で消える
 *   - NotifyFollow / PushSubscription … xId 文字列で紐づくため明示的に削除する
 * 開催中のスペースがあれば、先に LiveKit のルームも閉じる（DB 側は Cascade で消える）。
 */
export async function deleteUserAccount(user: { id: string; xId: string }): Promise<void> {
  const activeSpaces = await db.space.findMany({ where: { userId: user.id, endedAt: null }, select: { id: true } });
  for (const space of activeSpaces) {
    try {
      await getRoomService().deleteRoom(space.id);
    } catch (e) {
      logSystem({ level: "warn", event: "account.delete.room-delete-failed", error: e, detail: { spaceId: space.id } });
    }
  }

  await db.$transaction([
    db.notifyFollow.deleteMany({ where: { OR: [{ followerXId: user.xId }, { hostXId: user.xId }] } }),
    db.pushSubscription.deleteMany({ where: { OR: [{ userId: user.id }, { xId: user.xId }] } }),
    db.user.delete({ where: { id: user.id } }),
  ]);
}
