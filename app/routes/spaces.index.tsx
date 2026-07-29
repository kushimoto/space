// app/routes/spaces.index.tsx
import { useLoaderData } from "react-router";
import { SpeakerWaveIcon, RocketLaunchIcon, ArrowRightEndOnRectangleIcon } from "@heroicons/react/24/outline";
import { LegalFooter } from "~/components/legal-document";
import type { Route } from "./+types/spaces.index";
import { db } from "~/utils/db.server";
import { getSessionFromRequest } from "~/utils/session.server";

export async function loader({ request }: Route.LoaderArgs) {
  // 🔒 セッションからログイン中のユーザーIDを取得
  const session = await getSessionFromRequest(request);
  const userId = session.get("userId");

  // 🟢 【仕様】当サーバーにアカウントがあるかチェック
  const loggedInUser = userId
    ? await db.user.findUnique({ where: { id: userId } })
    : null;

  return {
    isAuthenticated: !!loggedInUser,
    // 個別スペースは Space.id で識別するため、ここではスペース一覧へ誘導する
    mySpaceUrl: loggedInUser ? "/spaces" : null,
  };
}

export default function SpacesIndex() {
  const { isAuthenticated, mySpaceUrl } = useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col min-h-[100dvh] bg-slate-900 text-white p-6 sm:p-8 items-center justify-center space-y-6">
      <h1 className="text-3xl font-bold inline-flex items-center gap-1.5"><SpeakerWaveIcon className="w-5 h-5 shrink-0" aria-hidden="true" />Spaces</h1>
      
      {isAuthenticated && mySpaceUrl ? (
        <div className="space-y-4 text-center">
          <p className="text-slate-400">アカウントが確認されました。あなたのスペースを開始できます。</p>
          <a
            href={mySpaceUrl}
            className="inline-flex items-center gap-1.5 px-8 py-4 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-full shadow-lg transition-all text-lg"
          >
            <RocketLaunchIcon className="w-5 h-5 shrink-0" aria-hidden="true" />自分の部屋（スペース）を開く
          </a>
        </div>
      ) : (
        <div className="text-center space-y-4">
          <p className="text-slate-400">サインインしてスペースを作成・入室しましょう。</p>
          <a
            href="/auth/twitter?redirectTo=/spaces"
            className="inline-flex items-center gap-2 px-8 py-4 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-full shadow-lg transition-all text-lg"
          >
            <ArrowRightEndOnRectangleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            𝕏 でサインイン
          </a>
          <p className="text-slate-500 text-sm">
            部屋を作成するホスト登録には管理者パスワードが必要です。<br />
            ゲストはサインイン後そのまま参加できます。
          </p>
        </div>
      )}

      {/* ゲストは「利用をもって同意」となるため、入口に規約への導線を置く */}
      <LegalFooter className="pt-4" />
    </div>
  );
}