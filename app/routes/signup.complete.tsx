// app/routes/signup.complete.tsx
import { data, redirect, useLoaderData } from "react-router";
import { LockClosedIcon } from "@heroicons/react/24/outline";
import type { Route } from "./+types/signup.complete";
import { getSession, commitSession } from "~/utils/session.server";
import { consumeTokenAndLogin } from "~/utils/registration.server";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const tempXUser = session.get("xUser");

  // Xの認証を通らずにこのURLに直接アクセスした場合は追い返す
  if (!tempXUser) return redirect("/signup");

  return { tempXUser };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const tempXUser = session.get("xUser");
  if (!tempXUser) return redirect("/signup");

  const formData = await request.formData();
  const code = formData.get("code");

  // 使い捨て登録トークンを消費してホストアカウントを作成し、ログイン状態を記録（共通処理）。
  const outcome = await consumeTokenAndLogin({ request, session, code, xUser: tempXUser });
  if (!outcome.ok) {
    return data({ error: "登録コードが無効か、期限切れです。管理者に発行を依頼してください。" }, { status: 400 });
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
    <div className="flex h-screen items-center justify-center bg-slate-900 text-white">
      <div className="w-full max-w-md p-8 bg-slate-800 rounded-xl shadow-xl space-y-6">
        <div className="text-center space-y-2">
          <h2 className="text-xl font-bold">連携中のXアカウントを確認</h2>
          <div className="flex items-center justify-center space-x-3 bg-slate-700/40 p-3 rounded-lg border border-slate-700 inline-flex mx-auto">
            <img src={tempXUser.profileImageUrl} className="w-10 h-10 rounded-full" alt="" />
            <div className="text-left">
              <p className="font-bold text-sm">{tempXUser.name}</p>
              <p className="text-xs text-slate-400">@{tempXUser.username}</p>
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

          <button type="submit" className="w-full py-3 bg-indigo-600 hover:bg-indigo-500 rounded font-bold transition-all shadow-md">
            アカウント登録を完了する
          </button>
        </form>
      </div>
    </div>
  );
}