// app/routes/auth.verify-email.tsx
//
// メール確認リンクの着地点。loader でトークンを単回消費して User を作成し、
// その場のセッションにログイン状態(userId)をセットする（=別ブラウザ/シークレットで開いても成立）。
// 成功時は /spaces へリダイレクト。失敗時のみこのページ（エラーカード）を描画する。

import { redirect, useLoaderData, Link } from "react-router";
import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { consumeEmailVerification } from "~/utils/email-verification.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/auth.verify-email";

export async function loader({ request }: Route.LoaderArgs) {
  const token = new URL(request.url).searchParams.get("token");
  const result = await consumeEmailVerification(token);

  if ("user" in result) {
    const session = await getSessionFromRequest(request);
    session.set("userId", result.user.id);
    session.unset("xUser");
    await logOperation({
      request,
      action: "auth.register",
      outcome: "success",
      target: { type: "user", id: result.user.id, name: result.user.username },
      detail: { via: "email", alreadyRegistered: !!result.alreadyRegistered },
    });
    return redirect("/spaces", { headers: { "Set-Cookie": await commitSession(session) } });
  }

  await logOperation({ request, action: "auth.register", outcome: "failure", message: result.error, detail: { via: "email" } });
  const message =
    result.error === "email_taken"
      ? "このメールアドレスは既に別のアカウントで使用されています。"
      : result.error === "create_failed"
      ? "登録処理でエラーが発生しました。時間をおいて再度お試しください。"
      : "確認リンクが無効か、有効期限が切れています。もう一度お試しください。";
  return { error: message };
}

export default function VerifyEmail() {
  const data = useLoaderData<typeof loader>();
  // 成功時は loader が redirect するため、ここに来るのは失敗時のみ。
  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-slate-800 border border-slate-700 p-6 sm:p-8 rounded-xl shadow-2xl text-center space-y-4">
        <ExclamationTriangleIcon className="w-9 h-9 mx-auto text-rose-400" aria-hidden="true" />
        <h1 className="text-xl font-bold">メール確認に失敗しました</h1>
        <p className="text-sm text-slate-400">{data.error}</p>
        <Link to="/signup" className="inline-block w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-lg font-bold transition-colors">
          最初からやり直す
        </Link>
      </div>
    </div>
  );
}
