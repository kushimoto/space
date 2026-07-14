import { data, redirect, useLoaderData, Link, useNavigation, Form } from "react-router";
import { getSession, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import type { Route } from "./+types/spaces";

// 📥 画面表示用のデータ取得
export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const userId = session.get("userId");

  // ゲストの場合も user は null になるだけで、エラーにはしない
  let user = null;
  if (userId) {
    user = await db.user.findUnique({ where: { id: userId } });
  }

  // 全スペースを取得
  const allSpaces = await db.space.findMany({
    include: { user: true },
    orderBy: { createdAt: "desc" },
  });

  return { user, allSpaces };
}

// 📤 action は変更なし（そのまま利用可能）
export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const userId = session.get("userId");
  if (!userId) return redirect("/signup");

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "sync-following") {
    const xUser = session.get("xUser");
    const accessToken = session.get("accessToken");
    if (!xUser || !accessToken) return data({ error: "認証切れです" }, { status: 401 });

    try {
      const response = await fetch(`https://api.twitter.com/2/users/${xUser.xId}/following?max_results=1000`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const resData = await response.json();
      const followingXIds: string[] = resData.data?.map((u: any) => u.id) || [];

      await db.$transaction([
        db.xFollowing.deleteMany({ where: { hostXId: xUser.xId } }),
        db.xFollowing.createMany({
          data: followingXIds.map((targetId) => ({ hostXId: xUser.xId, targetXId: targetId })),
          skipDuplicates: true,
        }),
        db.user.update({ where: { id: userId }, data: { followingUpdatedAt: new Date() } }),
      ]);
      return data({ success: true, count: followingXIds.length }, { headers: { "Set-Cookie": await commitSession(session) } });
    } catch (error) {
      return data({ error: "同期失敗" }, { status: 500 });
    }
  }

  if (intent === "create") {
    const name = formData.get("name") as string;
    if (!name || name.trim() === "") return data({ error: "名前を入力してください" }, { status: 400 });
    await db.space.create({ data: { name: name.trim(), userId: userId } });
    return null;
  }

  if (intent === "delete") {
    const spaceId = formData.get("spaceId") as string;
    await db.space.deleteMany({ where: { id: spaceId, userId: userId } });
    return null;
  }

  return null;
}

export default function SpacesIndex({ actionData }: Route.ComponentProps) {
  const { user, allSpaces } = useLoaderData<typeof loader>();
  const navigation = useNavigation();

  // フィルタリング
  const mySpaces = user ? allSpaces.filter((s) => s.userId === user.id) : [];
  const otherSpaces = user 
    ? allSpaces.filter((s) => s.userId !== user.id) 
    : allSpaces; // ログインしてなければ全部その他

  const isSyncing = navigation.formData?.get("intent") === "sync-following";

  return (
    <div className="min-h-screen bg-slate-900 text-white p-8">
      <div className="max-w-4xl mx-auto space-y-8">
        
        {/* ヘッダー・プロフィール（ログイン中のみ表示） */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-slate-700 pb-5 gap-4">
          <h1 className="text-2xl font-bold">🪐 スペース一覧</h1>
          {user && (
            <div className="flex items-center gap-3">
               {/* 🔄 𝕏フォロー一覧 同期ボタン */}
               <Form method="post">
                <input type="hidden" name="intent" value="sync-following" />
                <button
                  type="submit"
                  disabled={isSyncing}
                  className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-xs text-slate-300 px-3 py-2 rounded-full border border-slate-700 transition-all active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed"
                >
                  {isSyncing ? (
                    <>
                      <span className="animate-spin inline-block w-3 h-3 border-2 border-slate-400 border-t-transparent rounded-full"></span>
                        𝕏同期中...
                    </>
                  ) : (
                    <>🔄 𝕏フォロー更新</>
                  )}
                </button>
               </Form>
               <div className="flex items-center space-x-3 bg-slate-800 px-4 py-2 rounded-full border border-slate-700">
                  <img src={user.profileImageUrl} className="w-8 h-8 rounded-full" alt="" />
                  <span className="text-sm font-medium">{user.name}</span>
               </div>
            </div>
          )}
        </div>

        {/* フォーム：ログイン中のみ表示 */}
        {user && (
          <div className="bg-slate-800 p-6 rounded-xl border border-slate-700 space-y-4">
            <h2 className="text-lg font-semibold text-indigo-400">✨ 新しいスペースを作成</h2>
            <Form method="post" className="flex flex-col sm:flex-row gap-3">
              <input type="hidden" name="intent" value="create" />
              <input type="text" name="name" required className="flex-1 bg-slate-900 border border-slate-600 rounded-lg px-4 py-2 text-sm" />
              <button type="submit" className="bg-indigo-600 px-5 py-2 rounded-lg text-sm">作成する</button>
            </Form>
          </div>
        )}

        {/* リスト表示 */}
        <div className="space-y-8">
          {user && (
            <section>
              <h2 className="text-lg font-semibold text-slate-300 mb-4">自分のスペース</h2>
              {mySpaces.length > 0 ? <SpaceGrid spaces={mySpaces} isOwner={true} /> : <p className="text-slate-500 text-sm">作成したスペースはありません。</p>}
            </section>
          )}

          <section>
            <h2 className="text-lg font-semibold text-slate-300 mb-4">公開中のスペース</h2>
            {otherSpaces.length > 0 ? (
              <SpaceGrid spaces={otherSpaces} isOwner={false} />
            ) : (
              <p className="text-slate-500 text-sm">現在公開中のスペースはありません。</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

// カード表示用（削除ボタンの条件分岐を追加）
function SpaceGrid({ spaces, isOwner }: { spaces: any[], isOwner: boolean }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      {spaces.map((space) => (
        <div key={space.id} className="bg-slate-800 p-5 rounded-xl border border-slate-700">
          <div className="flex justify-between items-start">
            <h3 className="font-bold text-lg">{space.name}</h3>
            {isOwner && (
              <Form method="post" onSubmit={(e) => !confirm("削除しますか？") && e.preventDefault()}>
                <input type="hidden" name="intent" value="delete" />
                <input type="hidden" name="spaceId" value={space.id} />
                <button type="submit" className="text-red-400 hover:text-red-300">🗑️</button>
              </Form>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-2">Host: {space.user.name}</p>
          <div className="mt-4 flex justify-end">
            <Link to={`/spaces/${space.id}`} className="bg-indigo-600 px-4 py-2 rounded-lg text-xs">中に入る →</Link>
          </div>
        </div>
      ))}
    </div>
  );
}