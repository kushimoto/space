import { redirect, useLoaderData, Link } from "react-router";
import { StarIcon } from "@heroicons/react/24/solid";
import { ArrowLeftIcon } from "@heroicons/react/24/outline";
import { getSessionFromRequest } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { logOperation } from "~/utils/log.server";
import { NotifyFollowCard } from "~/components/host-card";
import type { Route } from "./+types/following";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");
  if (!xUser) return redirect("/auth/twitter?redirectTo=/following");

  const follows = await db.notifyFollow.findMany({
    where: { followerXId: xUser.xId },
    orderBy: { createdAt: "desc" },
  });
  return { follows };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  const xUser = session.get("xUser");
  if (!xUser) return redirect("/auth/twitter?redirectTo=/following");

  const formData = await request.formData();
  const intent = formData.get("intent");
  if (intent === "unfollow") {
    const hostXId = formData.get("hostXId") as string;
    if (hostXId) await db.notifyFollow.deleteMany({ where: { followerXId: xUser.xId, hostXId } });
    await logOperation({
      request,
      action: "follow.unfollow",
      outcome: "success",
      detail: { hostXId },
    });
  }
  return null;
}

export default function Following() {
  const { follows } = useLoaderData<typeof loader>();

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-1.5"><StarIcon className="w-5 h-5 shrink-0" aria-hidden="true" />通知フォロー中</h1>
          <Link to="/spaces" className="shrink-0 text-slate-400 hover:text-indigo-400 text-sm inline-flex items-center gap-1.5"><ArrowLeftIcon className="w-5 h-5 shrink-0" aria-hidden="true" />一覧</Link>
        </div>

        <p className="text-sm text-slate-400">
          フォロー中のホストが<strong className="text-slate-200">公開スペース</strong>を開くと、プッシュ通知が届きます。
        </p>

        {follows.length === 0 ? (
          <div className="bg-slate-800 border border-slate-700 rounded-xl p-8 text-center text-slate-400 text-sm">
            まだ誰もフォローしていません。<br />
            ホストのスペースを開いて「⭐ 通知フォロー」を押すと登録されます。
          </div>
        ) : (
          <ul className="space-y-3">
            {follows.map((f) => (
              <NotifyFollowCard key={f.id} follow={f} unfollowIntent="unfollow" />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
