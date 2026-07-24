// app/routes/auth.verify-admin.tsx
import { redirect, data, Form, useActionData, useLoaderData } from "react-router";
import { KeyIcon, ExclamationTriangleIcon, SpeakerWaveIcon } from "@heroicons/react/24/outline";
import { getSession, commitSession } from "~/utils/session.server";
import { SPACE_PATH_RE } from "~/utils/routing";
import { consumeTokenAndLogin } from "~/utils/registration.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/auth.verify-admin";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");

  if (!xUser) return redirect("/signup");
  if (session.get("userId")) return redirect("/spaces");

  // 一般ゲストが下のボタンを押した時のために、戻り先URLをフロントに渡す
  const redirectTo = session.get("auth_redirect_to") || "/spaces";

  return { redirectTo };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");

  if (!xUser) return redirect("/signup");

  const formData = await request.formData();
  const intent = formData.get("intent");
  const redirectTo = session.get("auth_redirect_to") || "/spaces";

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

  // 👑 パターンB：ホストとしてアカウントを作成する（使い捨て登録トークンを消費。共通処理）
  const code = formData.get("code");

  const outcome = await consumeTokenAndLogin({ request, session, code, xUser });
  if (!outcome.ok) {
    return data({ error: "登録コードが無効か、期限切れです。管理者に発行を依頼してください。" }, { status: 400 });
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
  const actionData = useActionData<typeof action>();

  // 戻り先が個別スペースならそのURLを、なければ「トップページ」等のテキスト表現に
  const isSpecificSpace = SPACE_PATH_RE.test(redirectTo);

  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-slate-800 border border-slate-700 p-8 rounded-xl shadow-2xl space-y-6">
        <div className="text-center space-y-2">
          <KeyIcon className="w-9 h-9 mx-auto text-indigo-400" aria-hidden="true" />
          <h1 className="text-xl font-bold text-slate-100">アカウント作成の確認</h1>
          <p className="text-xs text-slate-400">
            当サーバーでスペースを主催（ホストアカウント作成）するには、管理者が発行した登録コードが必要です。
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
            {actionData?.error && (
              <p className="text-xs text-rose-400 mt-2 flex items-center gap-1">
                <ExclamationTriangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> {actionData.error}
              </p>
            )}
          </div>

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