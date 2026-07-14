// app/routes/signup.complete.tsx
import { data, redirect, useLoaderData } from "react-router";
import type { Route } from "./+types/signup.complete";
import { getSession, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server"; // 🟢 前ステップで作成した Prisma7 仕様の db

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const tempXUser = session.get("temp_x_user");

  // Xの認証を通らずにこのURLに直接アクセスした場合は追い返す
  if (!tempXUser) return redirect("/signup");

  return { tempXUser };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const tempXUser = session.get("temp_x_user");
  if (!tempXUser) return redirect("/signup");

  const formData = await request.formData();
  const adminPassword = formData.get("adminPassword");

  // 1️⃣ 【仕様】管理者パスワードの厳格なチェック
  if (adminPassword !== process.env.ADMIN_PASSWORD) {
    return data({ error: "管理者パスワードが正しくありません。登録権限がありません。" }, { status: 403 });
  }

  try {
    // 2️⃣ 【仕様】Xアカウント情報を元に、当サーバーに本物のプリズマレコードを作成
    const newUser = await db.user.create({
      data: {
        xId: tempXUser.xId,
        username: tempXUser.username,
        name: tempXUser.name,
        profileImageUrl: tempXUser.profileImageUrl,
        followingXIds: [], // 初回は空の配列
      },
    });

    // 一時データを破棄し、正式なログイン状態（ユーザーID）をセッションに記録
    session.unset("temp_x_user");
    session.set("userId", newUser.id); 

    return redirect("/spaces", {
      headers: { "Set-Cookie": await commitSession(session) },
    });
  } catch (err) {
    return data({ error: "このXアカウントは既に当サーバーに登録されています。" }, { status: 400 });
  }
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
            <label className="block text-sm font-medium text-slate-300 mb-1">
              🔐 登録用 管理者パスワード
            </label>
            <input
              type="password"
              name="adminPassword"
              required
              placeholder="招待コードまたはパスワード"
              className="w-full px-4 py-2 rounded bg-slate-700 border border-slate-600 focus:outline-none focus:border-indigo-500"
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