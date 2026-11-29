// app/routes/signup.complete.tsx
import { data, redirect, useLoaderData } from "react-router";
import { LockClosedIcon } from "@heroicons/react/24/outline";
import type { Route } from "./+types/signup.complete";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { consumeTokenAndLogin } from "~/utils/registration.server";
import { LegalConsentCheckbox, CONSENT_FIELD, isConsentChecked } from "~/components/legal-consent";
import { Avatar } from "~/components/avatar";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const tempXUser = session.get("xUser");

  // Xの認証を通らずにこのURLに直接アクセスした場合は追い返す
  if (!tempXUser) return redirect("/signup");

  return { tempXUser };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const tempXUser = session.get("xUser");
  if (!tempXUser) return redirect("/signup");

  const formData = await request.formData();
  const code = formData.get("code");

  // 使い捨て登録トークンを消費してホストアカウントを作成し、ログイン状態を記録（共通処理）。
  // 規約同意の検証も共通処理側で行う（チェックボックスはクライアントで外せるため）。
  const outcome = await consumeTokenAndLogin({
    request,
    session,
    code,
    xUser: tempXUser,
    agreed: isConsentChecked(formData.get(CONSENT_FIELD)),
  });
  if (!outcome.ok) {
    const message =
      outcome.reason === "not_agreed"
        ? "利用規約とプライバシーポリシーへの同意が必要です。"
        : "登録コードが無効か、期限切れです。管理者に発行を依頼してください。";
    return data({ error: message }, { status: 400 });
  }

  // この経路固有: 一時データ（xUser）を破棄する。
  session.unset("xUser");

  return redirect("/spaces", {
    headers: { "Set-Cookie": await commitSession(session) },
  });
}

export default function SignupComplete({ actionData }: Route.ComponentProps) {
  const { tempXUser } = useLoaderData<typeof loader>();

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-slate-900 text-white p-4">
      <div className="w-full max-w-md p-6 sm:p-8 bg-slate-800 rounded-xl shadow-xl space-y-6">
        <div className="text-center space-y-2">
          <h2 className="text-xl font-bold">連携中のXアカウントを確認</h2>
          <div className="inline-flex items-center gap-3 max-w-full bg-slate-700/40 p-3 rounded-lg border border-slate-700 mx-auto">
            <Avatar src={tempXUser.profileImageUrl} className="w-10 h-10 rounded-full shrink-0" />
            <div className="text-left min-w-0">
              <p className="font-bold text-sm truncate">{tempXUser.name}</p>
              <p className="text-xs text-slate-400 truncate">@{tempXUser.username}</p>
            </div>
          </div>
        </div>

        {actionData?.error && (
          <p className="p-3 bg-rose-900/50 border border-rose-500 rounded text-sm text-rose-300">{actionData.error}</p>
        )}

        <form method="post" className="space-y-4">
          <div>
            <label className="flex text-sm font-medium text-slate-300 mb-1 items-center gap-1.5">
              <LockClosedIcon className="w-5 h-5 shrink-0" aria-hidden="true" />ホスト登録コード（管理者が発行）
            </label>
            <input
              type="text"
              name="code"
              required
              autoComplete="off"
              autoCapitalize="characters"
              placeholder="XXXX-XXXX-XXXX-XXXX"
              className="w-full px-4 py-2 rounded bg-slate-700 border border-slate-600 font-mono tracking-wider focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* 📜 アカウント作成には規約同意が必須（サーバー側でも検証している） */}
          <LegalConsentCheckbox />

          <button type="submit" className="w-full py-3 bg-indigo-600 hover:bg-indigo-500 rounded font-bold transition-all shadow-md">
            アカウント登録を完了する
          </button>
        </form>
      </div>
    </div>
  );
}