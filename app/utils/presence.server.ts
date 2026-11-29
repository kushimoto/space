// app/utils/presence.server.ts
//
// 入退室（presence）の確定ロジック。発生源は LiveKit webhook（サーバ権威）。
//
//  意図せぬリロード/瞬断（自動再接続）を入退室として扱わないため、退室は
//  「猶予つきデバウンス」で確定させる:
//    - participant_left を受けたら即座には確定せず、GRACE_MS 待つ。
//    - 猶予内に同一ユーザーの participant_joined が来たら、その退室と再入室を
//      両方とも打ち消す（= 継続入室とみなす）。
//    - 猶予を過ぎて再入室が来なければ、そこで初めて「退室」を確定する。
//
//  確定したイベントのみを DB(SpacePresenceEvent) に保存し、同時に OpenSearch へ
//  監査ログを送る。スペース画面の「入退室記録」表示は DB を loader 経由で読む
//  （5秒ごとの再検証でほぼ即時に反映）ので、表示とログが常に一致する。
//
//  デバウンス状態はこのモジュールのメモリに保持する（server.js / dev vite いずれも
//  単一の長寿命 Node プロセスなので、プロセス内で一貫する）。プロセス再起動時に
//  未確定の退室が消えても、実害は「その退室が記録されない」程度で安全側に倒れる。

import { db } from "./db.server";
import { logRoomEvent } from "./log.server";

// 再接続の猶予。これより短い離脱→再入室はリロード/瞬断とみなして無視する。
const GRACE_MS = 8000;

interface PresenceInfo {
  spaceId: string;
  identity: string; // LiveKit identity（= X のユーザーID）
  username?: string | null; // X のスクリーンネーム（@以降）
  name?: string | null;
  profileImageUrl?: string | null;
}

interface PendingLeave extends PresenceInfo {
  timer: ReturnType<typeof setTimeout>;
}

const pendingLeaves = new Map<string, PendingLeave>();

// identity → 接続元IP。LiveKit webhook には参加者のIPが含まれないため、
// 本人がページを開いた時点（loader のトークン発行リクエスト）で控えておき、
// 入退室確定時にログへ紐付ける。ページ読込は接続=webhook発火より前なので入室に間に合い、
// 退室時も（タブが生きている間 loader 再検証で更新され続ける）直近IPを使える。
// メモリ保持で十分（再起動時は次の再検証で再登録される。取り逃しても null に安全側フォールバック）。
const clientIps = new Map<string, string>();

function keyOf(spaceId: string, identity: string) {
  return `${spaceId}::${identity}`;
}

/** loader からの申告で、この参加者の接続元IPを控える。IPとして無効な値は無視。 */
export function rememberClientIp(spaceId: string, identity: string, ip: string | null | undefined): void {
  if (!ip || ip === "unknown") return;
  clientIps.set(keyOf(spaceId, identity), ip);
}

/**
 * 監査ログ用のスペース名を引く。
 * 入退室ログは webhook 由来でスペース名を持たないため、ここで補う（/admin/logs で
 * 「どのスペースの入退室か」がスペースIDだけだと追えない）。消えていれば null でログは出す。
 */
export async function spaceNameForLog(spaceId: string): Promise<string | null> {
  try {
    const space = await db.space.findUnique({ where: { id: spaceId }, select: { name: true } });
    return space?.name ?? null;
  } catch {
    return null; // ログの付加情報なので、失敗しても記録自体は止めない
  }
}

async function commit(kind: "join" | "leave", info: PresenceInfo) {
  try {
    await db.spacePresenceEvent.create({
      data: {
        spaceId: info.spaceId,
        userId: info.identity,
        name: info.name ?? null,
        profileImageUrl: info.profileImageUrl ?? null,
        kind,
      },
    });
  } catch (e) {
    // 終了直後などで space が消えている場合は握りつぶす（表示・ログを止めない）。
    console.error(`[presence] ${kind} の保存に失敗`, e);
  }
  const key = keyOf(info.spaceId, info.identity);
  logRoomEvent({
    action: kind === "join" ? "space.join" : "space.leave",
    spaceId: info.spaceId,
    spaceName: await spaceNameForLog(info.spaceId),
    identity: info.identity,
    username: info.username,
    name: info.name,
    ip: clientIps.get(key) ?? null,
  });
  // 退室確定後は覚えていたIPを解放する（以後の再入室は新たに loader が登録する）。
  if (kind === "leave") clientIps.delete(key);
}

/** participant_joined。保留中の退室があればリロード/瞬断として打ち消し、無ければ入室を確定。 */
export function handleJoin(info: PresenceInfo): void {
  const key = keyOf(info.spaceId, info.identity);
  const pending = pendingLeaves.get(key);
  if (pending) {
    // 猶予内の再入室 = 継続入室。退室・再入室を両方無視する。
    clearTimeout(pending.timer);
    pendingLeaves.delete(key);
    return;
  }
  void commit("join", info);
}

/** participant_left。猶予後に再入室が無ければ退室を確定する（デバウンス）。 */
export function handleLeave(info: PresenceInfo): void {
  const key = keyOf(info.spaceId, info.identity);
  if (pendingLeaves.has(key)) return; // 既に保留中（重複通知）
  const timer = setTimeout(() => {
    pendingLeaves.delete(key);
    void commit("leave", info);
  }, GRACE_MS);
  // Node のタイマーがプロセス終了を妨げないように（存在すれば）unref する。
  (timer as any)?.unref?.();
  pendingLeaves.set(key, { ...info, timer });
}

/** ルーム終了時：保留中の退室タイマーを破棄する（room.finished を別途ログ済みのため個別退室は出さない）。 */
export function clearRoom(spaceId: string): void {
  const prefix = `${spaceId}::`;
  for (const [key, pending] of pendingLeaves) {
    if (key.startsWith(prefix)) {
      clearTimeout(pending.timer);
      pendingLeaves.delete(key);
    }
  }
  for (const key of clientIps.keys()) {
    if (key.startsWith(prefix)) clientIps.delete(key);
  }
}
