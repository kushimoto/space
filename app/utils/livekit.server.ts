// app/utils/livekit.server.ts
//
// LiveKit サーバー SDK の生成を1箇所に集約する。
//   - RoomServiceClient（参加者一覧取得・強制退出・ルーム削除）
//   - AccessToken 発行（通常入室 / 管理者の確認用・聴取専用）
// 従来は各ルートに `new RoomServiceClient(process.env...!)` が5箇所、AccessToken 生成が
// 2箇所に散在していた。挙動は変えずにファクトリへ寄せる。

import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";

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
 *
 * 🖥 画面配信は**誰のトークンにも入れない**（マイクのみ）。
 *   `canPublishSources` を明示すると `canPublish` より優先され、**ここに挙げたソース以外は
 *   LiveKit サーバが公開を拒否する**。つまりクライアントを改造されても画面は流せない。
 *
 *   画面配信は「部屋に1枠」の取り合いにしたので、枠を取れた人にだけ入室後に
 *   SCREEN_SHARE を付与する（utils/screen-share.server.ts）。ホストも例外ではない：
 *   ホストのトークンにだけ最初から入れてしまうと、参加者が枠を持っている最中でも
 *   ホストが2枚目を流せてしまい「同時に1人」が破れる。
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
  at.addGrant({
    roomJoin: true,
    room: args.roomId,
    canPublish: true,
    canPublishSources: [TrackSource.MICROPHONE],
    canSubscribe: true,
    // 😴 スリープ表示（SleepReporter）が自分の participant attributes を更新するのに必要。
    //   名前や metadata 本体はサーバ発行のトークン値のままで、attributes だけが対象。
    canUpdateOwnMetadata: true,
  });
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
    // 😴 スリープ表示は管理者（確認入室）にも出す。参加者から見える存在である以上、
    //   画面から離れているかどうかも同じルールで見えるべき。
    canUpdateOwnMetadata: true,
  });
  return at.toJwt();
}
