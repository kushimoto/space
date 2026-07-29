// app/utils/livekit.server.ts
//
// LiveKit サーバー SDK の生成を1箇所に集約する。
//   - RoomServiceClient（参加者一覧取得・強制退出・ルーム削除）
//   - AccessToken 発行（通常入室 / 管理者の確認用・聴取専用）
// 従来は各ルートに `new RoomServiceClient(process.env...!)` が5箇所、AccessToken 生成が
// 2箇所に散在していた。挙動は変えずにファクトリへ寄せる。

import { AccessToken, RoomServiceClient } from "livekit-server-sdk";

// RoomServiceClient は HTTP クライアント（ステートレス）。従来どおり呼び出しごとに生成する。
export function getRoomService(): RoomServiceClient {
  return new RoomServiceClient(
    process.env.LIVEKIT_HTTP_URL!,
    process.env.LIVEKIT_API_KEY!,
    process.env.LIVEKIT_API_SECRET!
  );
}

/**
 * 通常入室トークン。発話・購読可。metadata に profileImageUrl / username を載せる
 * （入退室 webhook がここから username を復元する）。
 */
export function createJoinToken(args: {
  roomId: string;
  identity: string;
  name: string;
  profileImageUrl: string;
  username: string;
}): Promise<string> {
  const at = new AccessToken(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!, {
    identity: args.identity,
    name: args.name,
  });
  at.metadata = JSON.stringify({ profileImageUrl: args.profileImageUrl, username: args.username });
  at.addGrant({ roomJoin: true, room: args.roomId, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

/**
 * 管理者の確認用（聴取専用）トークン。
 *   canPublish:false=発話不可 / canSubscribe:true=聴取可
 *   canPublishData:true はチャット履歴同期(REQUEST_HISTORY 送信)のためだけに付与。
 *
 * ⚠️ hidden は付けない（＝他の参加者から見える）。
 *   かつては hidden:true の「不可視入室」だったが、参加者に知らせずに音声・チャットを
 *   確認するのは通信の秘密の観点で問題があるため、必ず参加者一覧に表示され、
 *   入室音・入退室記録・確認中バナーで全員に通知される仕様へ変更した。
 */
export function createSpyToken(args: { roomId: string; identity: string; name: string }): Promise<string> {
  const at = new AccessToken(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!, {
    identity: args.identity,
    name: args.name,
  });
  at.addGrant({
    roomJoin: true,
    room: args.roomId,
    canPublish: false,
    canPublishData: true,
    canSubscribe: true,
  });
  return at.toJwt();
}
