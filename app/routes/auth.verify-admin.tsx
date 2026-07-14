// app/routes/auth.verify-admin.tsx
import { redirect, data, Form, useActionData, useLoaderData } from "react-router";
import { getSession, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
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

  if (!xUser) return redirect("/login");

  const formData = await request.formData();
  const intent = formData.get("intent");
  const redirectTo = session.get("auth_redirect_to") || "/spaces";

  // 👥 パターンA：一般ゲストとして進む（参加したかったスペースへ流す）
  if (intent === "guest") {
    session.unset("userId"); 
    session.unset("auth_redirect_to");
    console.log(`[AUTH] 新規ユーザー (@${xUser.username}) がゲストとして通過。目的のURLへリダイレクト: ${redirectTo}`);
    
    return redirect(redirectTo, {
      headers: { "Set-Cookie": await commitSession(session) },
    });
  }

  // 👑 パターンB：管理者としてアカウントを作成する
  const password = formData.get("password");

  if (password !== process.env.SERVER_ADMIN_PASSWORD) {
    return data({ error: "管理者パスワードが正しくありません。" }, { status: 400 });
  }

  // パスワード正解：DBにホストとしてアカウントを新規作成
  const user = await db.user.create({
    data: {
      xId: xUser.xId,
      name: xUser.name,
      username: xUser.username,
      profileImageUrl: xUser.profileImageUrl,
    },
  });

  session.set("userId", user.id);
  session.unset("auth_redirect_to");
  console.log(`[AUTH] 新規ホスト (@${xUser.username}) のアカウントをDBに新規作成しました！`);

  // 管理者の場合はスペース作成画面、または元の画面へ
  const adminRedirect = redirectTo === "/spaces" ? "/spaces/new" : redirectTo;
  return redirect(adminRedirect, {
    headers: { "Set-Cookie": await commitSession(session) },
  });
}

export default function VerifyAdmin() {
  const { redirectTo } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  // 戻り先が個別スペースならそのURLを、なければ「トップページ」等のテキスト表現に
  const isSpecificSpace = /^\/spaces\/.+/.test(redirectTo) && redirectTo !== "/spaces/new";

  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-slate-800 border border-slate-700 p-8 rounded-xl shadow-2xl space-y-6">
        <div className="text-center space-y-2">
          <div className="text-3xl">🔑</div>
          <h1 className="text-xl font-bold text-slate-100">アカウント作成の確認</h1>
          <p className="text-xs text-slate-400">
            当サーバーでスペースを主催（ホストアカウント作成）するには、管理者パスワードが必要です。
          </p>
        </div>

        {/* 👑 ホストアカウント作成（要パスワード） */}
        <Form method="post" className="space-y-4 pt-2">
          <input type="hidden" name="intent" value="admin" />
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
              スペースを主催する（サーバー管理者パスワード）
            </label>
            <input
              type="password"
              name="password"
              placeholder="••••••••"
              required
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
            />
            {actionData?.error && (
              <p className="text-xs text-rose-400 mt-2 flex items-center gap-1">
                ⚠️ {actionData.error}
              </p>
            )}
          </div>

          <button
            type="submit"
            className="w-full bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-lg transition-all text-sm shadow-md active:scale-[0.99]"
          >
            パスワードを検証してホストアカウント作成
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
            className="w-full bg-slate-700 hover:bg-slate-600 text-slate-200 font-medium py-3 rounded-lg transition-all text-sm border border-slate-600 active:scale-[0.99]"
          >
            {isSpecificSpace ? "🎧 アカウントを作らずに元のスペースに参加する" : "🎧 アカウントを作らずにゲストとして進む"}
          </button>
        </Form>
      </div>
    </div>
  );
}