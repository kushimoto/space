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

import { WebhookReceiver } from "livekit-server-sdk";
import { handleJoin, handleLeave, clearRoom } from "~/utils/presence.server";
import { logRoomEvent } from "~/utils/log.server";
import type { Route } from "./+types/livekit.webhook";

const receiver = new WebhookReceiver(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!);

// スパイ（管理者・不可視）は入退室記録・ログの対象外。
function isSpyIdentity(identity: string | undefined): boolean {
  return !!identity && identity.startsWith("__admin_");
}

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
      case "participant_joined":
        if (spaceId && p && !isSpyIdentity(p.identity)) {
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
        if (spaceId && p && !isSpyIdentity(p.identity)) {
          const meta = parseMetadata(p.metadata);
          handleLeave({
            spaceId,
            identity: p.identity,
            username: meta.username,
            name: p.name || null,
            profileImageUrl: meta.profileImageUrl,
          });
        }
        break;

      case "room_finished":
        if (spaceId) {
          clearRoom(spaceId);
          logRoomEvent({ action: "space.room-finished", spaceId });
        }
        break;

      case "room_started":
        if (spaceId) logRoomEvent({ action: "space.room-started", spaceId });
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
