import webpush from "web-push";
import { db } from "./db.server";
import { logSystem } from "./log.server";

let configured = false;
function ensureConfigured(): boolean {
  if (configured) return true;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
  if (!pub || !priv) {
    console.warn("[push] VAPID keys が未設定のため通知を送信できません");
    return false;
  }
  webpush.setVapidDetails(subject, pub, priv);
  configured = true;
  return true;
}

type ClientSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };

export async function saveSubscription(
  sub: ClientSubscription,
  opts?: { userId?: string | null; xId?: string | null }
) {
  await db.pushSubscription.upsert({
    where: { endpoint: sub.endpoint },
    update: { p256dh: sub.keys.p256dh, auth: sub.keys.auth, userId: opts?.userId ?? null, xId: opts?.xId ?? null },
    create: {
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      userId: opts?.userId ?? null,
      xId: opts?.xId ?? null,
    },
  });
}

export async function deleteSubscription(endpoint: string) {
  await db.pushSubscription.deleteMany({ where: { endpoint } });
}

// 購読解除（本人チェック付き）。xId 紐付けのある購読は、セッションの xId と一致する本人のみ
// 解除できる（他人の endpoint を渡しての購読削除を防ぐ）。ゲスト購読（xId 無し）は
// 自分のブラウザからしか解除しないため endpoint 一致で解除可とする。
export async function deleteSubscriptionForActor(endpoint: string, sessionXId: string | null) {
  const sub = await db.pushSubscription.findUnique({ where: { endpoint } });
  if (!sub) return;
  if (sub.xId && sub.xId !== sessionXId) return; // 他人の購読は解除しない
  await db.pushSubscription.deleteMany({ where: { endpoint } });
}

type PushPayload = { title: string; body: string; url?: string; tag?: string };

async function sendToSubscriptions(
  subs: { endpoint: string; p256dh: string; auth: string }[],
  payload: PushPayload
) {
  if (!ensureConfigured()) return;
  const data = JSON.stringify(payload);
  const stale: string[] = [];
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, data);
      } catch (e: any) {
        const code = e?.statusCode;
        if (code === 404 || code === 410) stale.push(s.endpoint);
        else {
          // logSystem に一本化（console.error との二重出力を解消。ログ方針 docs/logging-policy.md）。
          logSystem({
            level: "warn",
            event: "push.send.failed",
            message: `Web Push 送信失敗 (status=${code ?? "?"})`,
            detail: { statusCode: code ?? null, body: e?.body ?? null },
          });
        }
      }
    })
  );
  if (stale.length) await db.pushSubscription.deleteMany({ where: { endpoint: { in: stale } } });
}

// 指定ホストを「通知フォロー」している人たちの購読へのみ送信する。
export async function sendPushToHostFollowers(
  hostXId: string,
  payload: PushPayload,
  opts?: { excludeXId?: string | null }
) {
  const follows = await db.notifyFollow.findMany({ where: { hostXId }, select: { followerXId: true } });
  let followerXIds = follows.map((f) => f.followerXId);
  if (opts?.excludeXId) followerXIds = followerXIds.filter((x) => x !== opts.excludeXId);
  if (followerXIds.length === 0) return;
  const subs = await db.pushSubscription.findMany({
    where: { xId: { in: followerXIds } },
    select: { endpoint: true, p256dh: true, auth: true },
  });
  await sendToSubscriptions(subs, payload);
}
