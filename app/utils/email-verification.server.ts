// app/utils/email-verification.server.ts
//
// メール確認による自己ホスト登録。registration.server.ts（トークン登録）と同じ
// 「原子的単回消費」パターンを踏襲する。
//  - createEmailVerification: 保留中の X プロフィール＋email を EmailVerification に保存し token を返す
//    （メール送信・リンク生成はルート側が行う）。別ブラウザで開いても成立するようスナップショット保持。
//  - consumeEmailVerification: token を単回消費して User を作成（email 付き）。

import crypto from "crypto";
import { db } from "~/utils/db.server";
import { logSystem } from "~/utils/log.server";
import { LEGAL_VERSION } from "~/content/legal";

type XUser = { xId: string; username: string; name: string; profileImageUrl: string };

const TTL_MS = 60 * 60 * 1000; // トークン有効期限 60分
const RATE_WINDOW_MS = 60 * 60 * 1000; // レート制限の窓 60分
const RATE_MAX = 3; // 同一Xアカウントの直近1時間の発行上限

// 実用的なメール形式チェック（厳密な RFC ではなく到達可能性の一次フィルタ）。
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 正規化（trim + lowercase）して妥当なら返す。無効なら null。
export function isValidEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!EMAIL_RE.test(email)) return null;
  return email;
}

export async function createEmailVerification(
  xUser: XUser,
  rawEmail: string | null | undefined,
  // 📜 規約同意。User の作成は確認リンクを開いた時点（別ブラウザの可能性あり）なので、
  //   同意はここで預かって EmailVerification に保存し、作成時に引き継ぐ。
  agreed: boolean
): Promise<{ ok: true; token: string; email: string } | { ok: false; error: "invalid_email" | "rate_limited" | "not_agreed" }> {
  // チェックボックスはクライアント側で外せるため、サーバー側でも必ず検証する。
  if (!agreed) return { ok: false, error: "not_agreed" };

  const email = isValidEmail(rawEmail);
  if (!email) return { ok: false, error: "invalid_email" };

  // レート制限: 同一Xアカウントが直近1時間に発行した件数
  const since = new Date(Date.now() - RATE_WINDOW_MS);
  const recent = await db.emailVerification.count({ where: { xId: xUser.xId, createdAt: { gt: since } } });
  if (recent >= RATE_MAX) return { ok: false, error: "rate_limited" };

  const token = crypto.randomBytes(32).toString("base64url"); // 256bit URL-safe
  await db.emailVerification.create({
    data: {
      token,
      email,
      xId: xUser.xId,
      username: xUser.username,
      name: xUser.name,
      profileImageUrl: xUser.profileImageUrl,
      expiresAt: new Date(Date.now() + TTL_MS),
      agreedTermsVersion: LEGAL_VERSION,
      agreedAt: new Date(),
    },
  });
  return { ok: true, token, email };
}

export async function consumeEmailVerification(
  rawToken: string | null | undefined
): Promise<
  | { user: Awaited<ReturnType<typeof db.user.create>>; alreadyRegistered?: boolean }
  | { error: "invalid" | "email_taken" | "create_failed" }
> {
  const token = (rawToken ?? "").trim();
  if (!token) return { error: "invalid" };

  // 対象レコード（プロフィールスナップショット＋email）を取得。
  const rec = await db.emailVerification.findUnique({ where: { token } });
  if (!rec) return { error: "invalid" };

  // 既にこのXアカウントがホストなら消費せずログイン（トークンを無駄遣いしない）。
  const existing = await db.user.findUnique({ where: { xId: rec.xId } });
  if (existing) return { user: existing, alreadyRegistered: true };

  // 原子的に消費（未使用＆未失効のときだけ1件更新できる＝同時クリックでも二重作成しない）。
  const now = new Date();
  const claimed = await db.emailVerification.updateMany({
    where: { token, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  if (claimed.count !== 1) return { error: "invalid" };

  try {
    const user = await db.user.create({
      data: {
        xId: rec.xId,
        username: rec.username,
        name: rec.name,
        profileImageUrl: rec.profileImageUrl,
        email: rec.email,
        // 確認メールを要求した時点の同意を、そのまま User の同意記録として引き継ぐ。
        agreedTermsVersion: rec.agreedTermsVersion,
        agreedAt: rec.agreedAt,
      },
    });
    return { user };
  } catch (e: any) {
    // 作成失敗時は消費を戻す（再試行可能に）。
    await db.emailVerification.updateMany({ where: { token }, data: { usedAt: null } });
    // email の一意制約違反（別アカウントで既に使用済み）は本人にのみ提示する。
    if (e?.code === "P2002") {
      const target = Array.isArray(e?.meta?.target) ? e.meta.target.join(",") : String(e?.meta?.target ?? "");
      if (target.includes("email")) return { error: "email_taken" };
    }
    logSystem({ level: "error", event: "user.create.failed", error: e, detail: { xId: rec.xId, via: "email" } });
    return { error: "create_failed" };
  }
}
