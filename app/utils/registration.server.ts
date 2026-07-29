// app/utils/registration.server.ts
// 🎟️ ホスト登録用の使い捨てトークン。管理画面(/admin)で発行し、一度使うと失効する（有効期限付き）。
import crypto from "crypto";
import type { Session } from "react-router";
import { db } from "~/utils/db.server";
import { logSystem, logOperation } from "~/utils/log.server";
import { LEGAL_VERSION } from "~/content/legal";

type XUser = { xId: string; username: string; name: string; profileImageUrl: string };

// 覚えやすい・打ちやすいコードを生成（XXXX-XXXX-XXXX-XXXX の16桁HEX）。
export function generateCode() {
  const raw = crypto.randomBytes(8).toString("hex").toUpperCase();
  return raw.match(/.{1,4}/g)!.join("-");
}

// 発行：期限（ミリ秒）を指定して1件作成する。ttlMs が null の場合は無期限。
export async function createRegistrationToken(ttlMs: number | null) {
  const expiresAt = ttlMs != null ? new Date(Date.now() + ttlMs) : null;
  return db.registrationToken.create({ data: { token: generateCode(), expiresAt } });
}

// 検証：未使用かつ未失効なトークン行を返す。無効なら null。
export async function validateRegistrationToken(rawToken: string | null | undefined) {
  const token = (rawToken ?? "").trim();
  if (!token) return null;
  const now = new Date();
  return db.registrationToken.findFirst({
    where: { token, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
  });
}

// 消費：トークンを検証しつつ原子的に「使用済み」化し、ホストユーザーを作成する。
//  - 既に同じXアカウントが登録済みならトークンを消費せず既存ユーザーを返す。
//  - 単回使用・期限切れは updateMany の where 条件で担保（同時実行でも二重消費しない）。
export async function consumeRegistrationToken(
  rawToken: string | null | undefined,
  xUser: XUser,
  // 📜 同意した規約の版。User 作成時にそのまま記録する（呼び出し側で同意済みを検証してから渡す）。
  agreedTermsVersion?: string
): Promise<
  | { user: Awaited<ReturnType<typeof db.user.create>>; alreadyRegistered?: boolean }
  | { error: "invalid" | "create_failed" }
> {
  const token = (rawToken ?? "").trim();
  if (!token) return { error: "invalid" };

  // 既に登録済みならトークンを無駄遣いしない
  const existing = await db.user.findUnique({ where: { xId: xUser.xId } });
  if (existing) return { user: existing, alreadyRegistered: true };

  // 原子的に消費（未使用＆未失効のときだけ 1 件更新できる）
  const now = new Date();
  const claimed = await db.registrationToken.updateMany({
    where: { token, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    data: { usedAt: now, usedByXId: xUser.xId },
  });
  if (claimed.count !== 1) return { error: "invalid" };

  try {
    const user = await db.user.create({
      data: {
        xId: xUser.xId,
        username: xUser.username,
        name: xUser.name,
        profileImageUrl: xUser.profileImageUrl,
        ...(agreedTermsVersion ? { agreedTermsVersion, agreedAt: new Date() } : {}),
      },
    });
    return { user };
  } catch (e) {
    // 作成に失敗したらトークンを未使用へ戻す（再利用可能に）
    await db.registrationToken.updateMany({ where: { token }, data: { usedAt: null, usedByXId: null } });
    // 監査基盤へ記録（従来は console.error のみで OpenSearch に残らなかった）。
    logSystem({ level: "error", event: "user.create.failed", error: e, detail: { xId: xUser.xId } });
    return { error: "create_failed" };
  }
}

/**
 * 登録コードを消費してホストアカウントを作成し、セッションへログイン状態を書き込む共通処理。
 * auth.verify-admin と signup.complete で重複していたフロー（消費→userId設定→監査ログ）を集約。
 * 呼び出し側固有の差分（auth_redirect_to / xUser の unset、遷移先）は各ルートで扱う。
 *   成功: session に userId をセット済みで { ok: true, userId } を返す
 *   失敗: 監査ログ（auth.register / failure）を記録済みで { ok: false, reason } を返す
 *
 * 📜 規約同意は「アカウントを作る全経路で必須」なのでここで検証する。
 *   チェックボックスはクライアント側で外せるため、フォームの required だけに頼らない。
 */
export async function consumeTokenAndLogin(args: {
  request: Request;
  session: Session;
  code: unknown;
  xUser: XUser;
  /** 利用規約・プライバシーポリシーに同意したか（フォームのチェックボックス由来） */
  agreed: boolean;
}): Promise<{ ok: true; userId: string } | { ok: false; reason: "not_agreed" | "invalid_token" }> {
  if (!args.agreed) {
    await logOperation({
      request: args.request,
      action: "auth.register",
      outcome: "denied",
      message: "terms_not_agreed",
    });
    return { ok: false, reason: "not_agreed" };
  }

  const result = await consumeRegistrationToken(args.code as string, args.xUser, LEGAL_VERSION);
  if ("error" in result) {
    await logOperation({
      request: args.request,
      action: "auth.register",
      outcome: "failure",
      message: result.error,
    });
    return { ok: false, reason: "invalid_token" };
  }
  args.session.set("userId", result.user.id);
  await logOperation({
    request: args.request,
    action: "auth.register",
    outcome: "success",
    target: { type: "user", id: result.user.id },
    detail: { via: "token", agreedTermsVersion: result.alreadyRegistered ? undefined : LEGAL_VERSION },
  });
  return { ok: true, userId: result.user.id };
}
