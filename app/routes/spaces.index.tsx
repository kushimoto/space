// app/routes/spaces.index.tsx
import { redirect, useLoaderData } from "react-router";
import type { Route } from "./+types/spaces.index";
import { db } from "~/utils/db.server";

export async function loader({ request }: Route.LoaderArgs) {
  // 🔒 セッション等からログイン中のユーザーIDを取得（仮）
  const currentUserId = "current_user_id_xyz"; 

  // 🟢 【仕様】当サーバーにアカウントがあるかチェック
  const loggedInUser = await db.user.findUnique({ where: { id: currentUserId } });
  
  return { 
    isAuthenticated: !!loggedInUser, 
    mySpaceUrl: loggedInUser ? `/spaces/${loggedInUser.id}` : null 
  };
}

export default function SpacesIndex() {
  const { isAuthenticated, mySpaceUrl } = useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col h-screen bg-slate-900 text-white p-8 items-center justify-center space-y-6">
      <h1 className="text-3xl font-bold">🔊 Spaces</h1>
      
      {isAuthenticated && mySpaceUrl ? (
        <div className="space-y-4 text-center">
          <p className="text-slate-400">アカウントが確認されました。あなたのスペースを開始できます。</p>
          <a
            href={mySpaceUrl}
            className="inline-block px-8 py-4 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-full shadow-lg transition-all text-lg"
          >
            🚀 自分の部屋（スペース）を開く
          </a>
        </div>
      ) : (
        <div className="text-center space-y-2">
          <p className="text-rose-400 font-semibold">⚠️ 部屋の作成には当サーバーのアカウントが必要です。</p>
          <p className="text-slate-500 text-sm">管理者からパスワードを付与してもらい、登録を完了させてください。</p>
        </div>
      )}
    </div>
  );
}