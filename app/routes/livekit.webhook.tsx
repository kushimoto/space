// app/routes/livekit.webhook.tsx
//
// LiveKit サーバからの webhook 受信エンドポイント（サーバ→サーバ）。
// 入退室（participant_joined / participant_left）とルーム終了（room_finished）を
// 権威ある発生源として受け取り、presence.server の猶予つきデバウンスへ渡す。
//
// これによりクライアントの自己申告に頼らず、切断・タブ閉じ・クラッシュでも
// 退室を確実に検知でき、OpenSearch への監査ログと画面表示の両方が正確になる。
//
// 設定: .devcontainer/livekit.yaml の `webhook.urls` にこのURLを登録する。
//   検証は WebhookReceiver が Authorization ヘッダ(JWT)と本文ハッシュで行う。

import { WebhookReceiver, TrackSource } from "livekit-server-sdk";
import { handleJoin, handleLeave, clearRoom, spaceNameForLog } from "~/utils/presence.server";
import { clearScreenShareLock } from "~/utils/screen-share.server";
import { logRoomEvent } from "~/utils/log.server";
import type { Route } from "./+types/livekit.webhook";

const receiver = new WebhookReceiver(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!);

// トークン発行時に metadata へ埋めた { profileImageUrl, username } を取り出す。
function parseMetadata(metadata: string | undefined): { profileImageUrl: string | null; username: string | null } {
  if (!metadata) return { profileImageUrl: null, username: null };
  try {
    const m = JSON.parse(metadata);
    return { profileImageUrl: m.profileImageUrl ?? null, username: m.username ?? null };
  } catch {
    return { profileImageUrl: null, username: null };
  }
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  const body = await request.text();
  const authHeader = request.headers.get("Authorization") ?? undefined;

  let event;
  try {
    // JWT 署名と本文ハッシュを検証（不正なら例外）。
    event = await receiver.receive(body, authHeader);
  } catch (e) {
    console.error("[livekit-webhook] 署名検証に失敗", e);
    return new Response("Unauthorized", { status: 401 });
  }

  const spaceId = event.room?.name;
  const p = event.participant;

  try {
    switch (event.event) {
      // 管理者の確認入室も除外せず記録する（参加者へ知らせるための入退室記録に載せる）。
      case "participant_joined":
        if (spaceId && p) {
          const meta = parseMetadata(p.metadata);
          handleJoin({
            spaceId,
            identity: p.identity,
            username: meta.username,
            name: p.name || null,
            profileImageUrl: meta.profileImageUrl,
          });
        }
        break;

      case "participant_left":
        if (spaceId && p) {
          const meta = parseMetadata(p.metadata);
          handleLeave({
            spaceId,
            identity: p.identity,
            username: meta.username,
            name: p.name || null,
            profileImageUrl: meta.profileImageUrl,
          });
          // 🖥 配信者がタブを閉じた・落ちた場合の後始末。これが無いと枠が埋まったままになり
          //   誰も画面配信できなくなる。クライアントの自己申告に頼らずここで確実に空ける。
          //   ⚠️ 退室は presence 側で猶予デバウンスしているが、枠はデバウンスしない。
          //     瞬断で枠が空くのは「取り直せばよい」だけだが、枠が残るのは詰みになるため。
          void clearScreenShareLock(spaceId, p.identity);
        }
        break;

      // 🖥 ブラウザの「共有を停止」バーやトラック側の終了で公開が止まったとき。
      //   通常はクライアントが release を投げるが、それが届かない経路（クラッシュ直前など）
      //   でも枠を空けられるようにサーバ権威のイベントでも拾う。
      case "track_unpublished":
        if (spaceId && p && event.track?.source === TrackSource.SCREEN_SHARE) {
          void clearScreenShareLock(spaceId, p.identity);
        }
        break;

      // ルームの開始/終了も、監査ログでスペースIDだけだと追えないので名前を添える（§6.8）。
      case "room_finished":
        if (spaceId) {
          const spaceName = await spaceNameForLog(spaceId); // clearRoom より前に引く（行が消えていれば null）
          clearRoom(spaceId);
          void clearScreenShareLock(spaceId);
          logRoomEvent({ action: "space.room-finished", spaceId, spaceName });
        }
        break;

      case "room_started":
        if (spaceId) logRoomEvent({ action: "space.room-started", spaceId, spaceName: await spaceNameForLog(spaceId) });
        break;

      default:
        break;
    }
  } catch (e) {
    // webhook 処理の失敗は 200 で握りつぶす（LiveKit の無限リトライを避ける）。
    console.error("[livekit-webhook] 処理エラー", e);
  }

  return new Response(null, { status: 200 });
}
