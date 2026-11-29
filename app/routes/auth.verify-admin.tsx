// app/routes/auth.verify-admin.tsx
import { redirect, data, Form, useActionData, useLoaderData } from "react-router";
import { KeyIcon, ExclamationTriangleIcon, SpeakerWaveIcon, EnvelopeIcon, CheckCircleIcon } from "@heroicons/react/24/outline";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { SPACE_PATH_RE, safeRedirectTo } from "~/utils/routing";
import { consumeTokenAndLogin } from "~/utils/registration.server";
import { createEmailVerification } from "~/utils/email-verification.server";
import { LegalConsentCheckbox, CONSENT_FIELD, isConsentChecked } from "~/components/legal-consent";
import { sendVerificationEmail } from "~/utils/mail.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/auth.verify-admin";

// リバースプロキシ配下でも公開URLで確認リンクを組み立てる（内部 http://localhost にならないように）。
function publicOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  const proto = request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");

  if (!xUser) return redirect("/signup");
  if (session.get("userId")) return redirect("/spaces");

  // 一般ゲストが下のボタンを押した時のために、戻り先URLをフロントに渡す
  // 読むときも検査する（`/spaces.data` のような単一フェッチ内部 URL を掴んだ古い Cookie の救済も兼ねる）
  const redirectTo = safeRedirectTo(session.get("auth_redirect_to"));

  return { redirectTo };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");

  if (!xUser) return redirect("/signup");

  const formData = await request.formData();
  const intent = formData.get("intent");
  // 読むときも検査する（`/spaces.data` のような単一フェッチ内部 URL を掴んだ古い Cookie の救済も兼ねる）
  const redirectTo = safeRedirectTo(session.get("auth_redirect_to"));

  // 👥 パターンA：一般ゲストとして進む（参加したかったスペースへ流す）
  if (intent === "guest") {
    session.unset("userId");
    session.unset("auth_redirect_to");

    await logOperation({
      request,
      action: "auth.guest",
      outcome: "success",
      detail: { path: redirectTo },
    });

    return redirect(redirectTo, {
      headers: { "Set-Cookie": await commitSession(session) },
    });
  }

  // 📧 パターンC：メールアドレスで自己登録（管理者コード不要）。確認メールのリンクで登録を確定する。
  if (intent === "email-register") {
    const agreed = isConsentChecked(formData.get(CONSENT_FIELD));
    const result = await createEmailVerification(xUser, formData.get("email") as string, agreed);
    if (!result.ok) {
      if (result.error === "not_agreed") {
        await logOperation({ request, action: "auth.email.request", outcome: "denied", message: "terms_not_agreed" });
        return data({ error: "利用規約とプライバシーポリシーへの同意が必要です。", form: "email" as const }, { status: 400 });
      }
      if (result.error === "invalid_email") {
        await logOperation({ request, action: "auth.email.request", outcome: "failure", message: "invalid_email" });
        return data({ error: "正しいメールアドレスを入力してください。", form: "email" as const }, { status: 400 });
      }
      // rate_limited（本人のXアカウント単位の制限なので理由提示は enumeration にならない）
      await logOperation({ request, action: "auth.email.request", outcome: "denied", message: "rate_limited" });
      return data({ error: "確認メールの送信回数が上限に達しました。しばらく待ってから再度お試しください。", form: "email" as const }, { status: 429 });
    }
    const link = `${publicOrigin(request)}/auth/verify-email?token=${result.token}`;
    const sendRes = await sendVerificationEmail(result.email, link);
    await logOperation({
      request,
      action: "auth.email.request",
      outcome: sendRes.ok ? "success" : "failure",
      detail: { sent: sendRes.ok, reason: sendRes.reason ?? null },
    });
    if (!sendRes.ok) {
      const msg =
        sendRes.reason === "unconfigured"
          ? "現在メールでの登録は利用できません。管理者にお問い合わせいただくか、登録コードをご利用ください。"
          : "確認メールの送信に失敗しました。時間をおいて再度お試しください。";
      return data({ error: msg, form: "email" as const }, { status: 502 });
    }
    return data({ emailSent: true, email: result.email });
  }

  // 👑 パターンB：ホストとしてアカウントを作成する（使い捨て登録トークンを消費。共通処理）
  const code = formData.get("code");

  const outcome = await consumeTokenAndLogin({
    request,
    session,
    code,
    xUser,
    agreed: isConsentChecked(formData.get(CONSENT_FIELD)),
  });
  if (!outcome.ok) {
    const message =
      outcome.reason === "not_agreed"
        ? "利用規約とプライバシーポリシーへの同意が必要です。"
        : "登録コードが無効か、期限切れです。管理者に発行を依頼してください。";
    return data({ error: message, form: "token" as const }, { status: 400 });
  }

  // この経路固有: 認証後の戻り先を掃除する。
  session.unset("auth_redirect_to");

  // 管理者の場合はスペース一覧（作成フォームあり）、または元々行きたかった画面へ。
  // ※ かつては "/spaces/new" へ飛ばしていたが、そのルートは存在せず
  //   "/spaces/$id"(id="new") に一致して「部屋が見つかりません」になるため一覧へ。
  return redirect(redirectTo, {
    headers: { "Set-Cookie": await commitSession(session) },
  });
}

export default function VerifyAdmin() {
  const { redirectTo } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>() as
    | { error?: string; form?: "token" | "email"; emailSent?: boolean; email?: string }
    | undefined;

  // 戻り先が個別スペースならそのURLを、なければ「トップページ」等のテキスト表現に
  const isSpecificSpace = SPACE_PATH_RE.test(redirectTo);

  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-slate-800 border border-slate-700 p-6 sm:p-8 rounded-xl shadow-2xl space-y-6">
        <div className="text-center space-y-2">
          <KeyIcon className="w-9 h-9 mx-auto text-indigo-400" aria-hidden="true" />
          <h1 className="text-xl font-bold text-slate-100">アカウント作成の確認</h1>
          <p className="text-xs text-slate-400">
            当サーバーでスペースを主催（ホストアカウント作成）するには、<span className="text-slate-300">メールアドレスの確認</span>、または管理者が発行した登録コードが必要です。
          </p>
        </div>

        {/* 👑 ホストアカウント作成（要パスワード） */}
        <Form method="post" className="space-y-4 pt-2">
          <input type="hidden" name="intent" value="admin" />
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
              スペースを主催する（登録コード）
            </label>
            <input
              type="text"
              name="code"
              placeholder="XXXX-XXXX-XXXX-XXXX"
              required
              autoComplete="off"
              autoCapitalize="characters"
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white placeholder-slate-600 font-mono tracking-wider focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
            />
            {actionData?.form === "token" && actionData?.error && (
              <p className="text-xs text-rose-400 mt-2 flex items-center gap-1">
                <ExclamationTriangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> {actionData.error}
              </p>
            )}
          </div>

          {/* 📜 アカウント作成には規約同意が必須（サーバー側でも検証している） */}
          <LegalConsentCheckbox />

          <button
            type="submit"
            className="w-full bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-lg transition-all text-sm shadow-md active:scale-[0.99]"
          >
            登録コードでホストアカウントを作成
          </button>
        </Form>

        {/* 区切り線 */}
        <div className="relative flex py-2 items-center">
          <div className="flex-grow border-t border-slate-700"></div>
          <span className="flex-shrink mx-4 text-slate-500 text-xs">または</span>
          <div className="flex-grow border-t border-slate-700"></div>
        </div>

        {/* 📧 メールアドレスで自己登録（管理者コード不要） */}
        {actionData?.emailSent ? (
          <div className="bg-emerald-900/20 border border-emerald-800 rounded-lg p-4 text-center space-y-1">
            <CheckCircleIcon className="w-7 h-7 mx-auto text-emerald-400" aria-hidden="true" />
            <p className="text-sm font-bold text-emerald-300">確認メールを送信しました</p>
            <p className="text-xs text-slate-400">
              {actionData.email} 宛のメールに記載のリンクを開くと、ホスト登録が完了します（60分間有効）。
            </p>
          </div>
        ) : (
          <Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="email-register" />
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider">
              メールアドレスで登録（管理者コード不要）
            </label>
            <input
              type="email"
              name="email"
              placeholder="you@example.com"
              required
              autoComplete="email"
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
            />
            {actionData?.form === "email" && actionData?.error && (
              <p className="text-xs text-rose-400 flex items-center gap-1">
                <ExclamationTriangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> {actionData.error}
              </p>
            )}
            {/* 📜 メール登録も同じくアカウント作成なので同意必須。同意はメール確認レコードに預けて User 作成時に引き継ぐ。 */}
            <LegalConsentCheckbox />
            <button
              type="submit"
              className="w-full inline-flex items-center justify-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-lg transition-all text-sm shadow-md active:scale-[0.99]"
            >
              <EnvelopeIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
              確認メールを送ってホスト登録
            </button>
          </Form>
        )}

        {/* 区切り線 */}
        <div className="relative flex py-2 items-center">
          <div className="flex-grow border-t border-slate-700"></div>
          <span className="flex-shrink mx-4 text-slate-500 text-xs">または</span>
          <div className="flex-grow border-t border-slate-700"></div>
        </div>

        {/* 👥 一般ゲスト通過（参加しようとしていたスペースへ直行） */}
        <Form method="post">
          <input type="hidden" name="intent" value="guest" />
          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-1.5 bg-slate-700 hover:bg-slate-600 text-slate-200 font-medium py-3 rounded-lg transition-all text-sm border border-slate-600 active:scale-[0.99]"
          >
            <SpeakerWaveIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            {isSpecificSpace ? "アカウントを作らずに元のスペースに参加する" : "アカウントを作らずにゲストとして進む"}
          </button>
        </Form>
      </div>
    </div>
  );
}