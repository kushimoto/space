// app/components/host-card.tsx
//
// 通知フォロー中ホストのカード（アバター＋名前＋フォロー解除ボタン）。
// /account と /following でほぼ同一の JSX が重複していたため共通化した。
// 解除の intent はページごとに異なる（account: "unfollow-notify" / following: "unfollow"）ため prop で受け取る。

import { Form } from "react-router";

export type NotifyFollowItem = {
  id: string;
  hostXId: string;
  hostName: string | null;
  hostUsername: string | null;
  hostProfileImageUrl: string | null;
};

export function NotifyFollowCard({ follow, unfollowIntent }: { follow: NotifyFollowItem; unfollowIntent: string }) {
  return (
    <li className="flex items-center justify-between gap-3 bg-slate-800 border border-slate-700 rounded-xl p-3">
      <div className="flex items-center gap-3 min-w-0">
        <img
          src={follow.hostProfileImageUrl || "/default-avatar.svg"}
          className="w-10 h-10 rounded-full shrink-0"
          alt=""
        />
        <div className="min-w-0">
          <p className="font-semibold truncate">{follow.hostName || follow.hostUsername || follow.hostXId}</p>
          {follow.hostUsername && <p className="text-xs text-slate-400 truncate">@{follow.hostUsername}</p>}
        </div>
      </div>
      <Form method="post" className="shrink-0">
        <input type="hidden" name="intent" value={unfollowIntent} />
        <input type="hidden" name="hostXId" value={follow.hostXId} />
        <button
          type="submit"
          className="text-xs font-bold px-3 py-1.5 rounded-full border border-rose-800 bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 transition-colors active:scale-[0.98]"
        >
          フォロー解除
        </button>
      </Form>
    </li>
  );
}
