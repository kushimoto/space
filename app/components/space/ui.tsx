// app/components/space/ui.tsx
//
// スペース画面の表示系コンポーネント（LiveKit コンテキストや loader 型に依存しない部分）。
// ルート本体（spaces.$id.tsx）が肥大化していたため、副作用の少ない UI 部品をここへ切り出した。
// ※ 挙動は変えていない（移設＋import 変更＋props 型付けのみ）。

import * as React from "react";
import { Link, Form, useNavigation, useSubmit, useFetcher } from "react-router";
import {
  ArrowLeftStartOnRectangleIcon,
  ArrowRightEndOnRectangleIcon,
  PencilSquareIcon,
  CheckCircleIcon,
  XMarkIcon,
  BellAlertIcon,
} from "@heroicons/react/24/outline";
import { useConfirm } from "~/components/alert";
import { formatDuration } from "~/utils/message-format";
import { Avatar } from "~/components/avatar";
import { LegalFooter } from "~/components/legal-document";

// ⏱ 経過時間の表示。SSRとの不一致を避けるため初期値は開始時刻（=00:00）にし、
// マウント後に実時刻で1秒ごとに更新する。
export function ElapsedTimer({ startedAt }: { startedAt: string | Date }) {
  const start = React.useMemo(() => new Date(startedAt).getTime(), [startedAt]);
  const [now, setNow] = React.useState(start);
  React.useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  return (
    <div className="flex items-center gap-1.5 bg-slate-850 border border-slate-700 rounded-full px-3 py-1 text-sm font-bold tabular-nums text-slate-200" title="経過時間">
      <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" aria-hidden />
      {formatDuration(sec)}
    </div>
  );
}

// 🏁 終了済みスペースのステータス画面：ホスト・タイトル・配信時間・合計参加人数を表示する。
export function SpaceEndedStatus({ space, durationSec, totalParticipants, endedAtLabel }: { space: any; durationSec: number; totalParticipants: number; endedAtLabel: string }) {
  const avatar = (space.user?.profileImageUrl || "").replace("_normal", "_400x400") || "/default-avatar.svg";
  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-md bg-slate-800/60 border border-slate-700 rounded-2xl p-6 sm:p-8 text-center space-y-6">
        <span className="inline-block text-[10px] font-bold uppercase tracking-wider text-slate-300 bg-slate-700/60 px-3 py-1 rounded-full border border-slate-600">
          ■ 終了しました
        </span>
        <div className="flex flex-col items-center gap-3">
          <Avatar src={avatar} className="w-16 h-16 rounded-full object-cover border border-slate-600" />
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold wrap-break-word">{space.name}</h1>
            <p className="text-sm text-slate-400 mt-1">
              Host: {space.user?.name} <span className="text-slate-500">@{space.user?.username}</span>
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="bg-slate-900/60 border border-slate-700 rounded-xl p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">配信時間</p>
            <p className="text-2xl font-extrabold mt-1 tabular-nums">{formatDuration(durationSec)}</p>
          </div>
          <div className="bg-slate-900/60 border border-slate-700 rounded-xl p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">合計参加人数</p>
            <p className="text-2xl font-extrabold mt-1 tabular-nums">
              {totalParticipants}<span className="text-sm font-bold text-slate-400 ml-0.5">人</span>
            </p>
          </div>
        </div>
        <p className="text-xs text-slate-500">
          終了時刻: <span className="text-slate-300 font-semibold tabular-nums">{endedAtLabel}</span>
        </p>
        <Link to="/spaces" className="block w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-xl font-bold transition-colors">
          スペース一覧へ
        </Link>
      </div>
    </div>
  );
}

// 🔓 未認証で開いたときの「概要」画面（開催中のスペース）。
//
// ここに出してよいのは **URL を知っている誰に見えても構わない情報だけ**＝タイトル・ホスト・
// 開催中か・いま何人いるか。参加者が誰かや会話の中身は含めない（loader 側でも返していない）。
// 終了済みのスペースは認証の有無に関わらず SpaceEndedStatus を出すので、ここは開催中専用。
//
// ゲストは「利用をもって同意」の扱いなので、入室前に規約へ到達できる導線を必ず置く（§3 法務）。
export function SpacePreview({
  space, liveCount,
}: {
  space: { id: string; name: string; user: { name: string | null; username: string | null; profileImageUrl: string | null } };
  liveCount: number | null;
}) {
  const avatar = (space.user?.profileImageUrl || "").replace("_normal", "_400x400") || "/default-avatar.svg";
  // 参加は X 認証へ。戻り先を渡して、認証後そのままこの部屋へ入れる（ゲスト直通経路）。
  const joinHref = `/auth/twitter?redirectTo=${encodeURIComponent(`/spaces/${space.id}`)}`;
  return (
    <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-md bg-slate-800/60 border border-slate-700 rounded-2xl p-6 sm:p-8 text-center space-y-6">
        <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-rose-300 bg-rose-500/10 px-3 py-1 rounded-full border border-rose-500/30">
          <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-pulse" aria-hidden="true" />
          開催中
        </span>
        <div className="flex flex-col items-center gap-3">
          <Avatar src={avatar} className="w-16 h-16 rounded-full object-cover border border-slate-600" />
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold wrap-break-word">{space.name}</h1>
            <p className="text-sm text-slate-400 mt-1">
              Host: {space.user?.name} <span className="text-slate-500">@{space.user?.username}</span>
            </p>
          </div>
        </div>

        {/* 人数は LiveKit から取れなかったとき null になる。0人と区別して、その場合は出さない。 */}
        {liveCount !== null && (
          <div className="bg-slate-900/60 border border-slate-700 rounded-xl p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">いま参加している人</p>
            <p className="text-2xl font-extrabold mt-1 tabular-nums">
              {liveCount}<span className="text-sm font-bold text-slate-400 ml-0.5">人</span>
            </p>
          </div>
        )}

        <div className="space-y-2">
          <a href={joinHref} className="block w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-xl font-bold transition-colors">
            𝕏 でサインインして参加する
          </a>
          <p className="text-[11px] text-slate-500">
            会話・チャット・参加者一覧はサインイン後に表示されます。
          </p>
        </div>

        <Link to="/spaces" className="block text-xs text-slate-400 hover:text-slate-200 transition-colors">
          ほかのスペースを見る
        </Link>
        <LegalFooter />
      </div>
    </div>
  );
}

// 入退室記録。LiveKit webhook が確定・保存した DB イベント（loader 経由）から描画する。
//   サーバ側で猶予つきデバウンス済みのため、意図せぬリロード/瞬断は含まれない。
//   5秒ごとの loader 再検証で、ほぼ即時に最新へ更新される（全ユーザー同一内容）。
export type PresenceEvent = { id: string; kind: string; name: string | null; profileImageUrl: string | null; at: string | Date };
export function PresenceLog({ events }: { events: PresenceEvent[] }) {
  const listRef = React.useRef<HTMLDivElement>(null);

  // 記録が増えたら最下部へ自動スクロール
  React.useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [events.length]);

  return (
    <div>
      <h2 className="text-sm font-semibold text-slate-300 mb-2">入退室記録</h2>
      <div ref={listRef} className="max-h-40 overflow-y-auto bg-slate-900/40 border border-slate-700 rounded-lg p-2 space-y-1">
        {events.length === 0 ? (
          <p className="text-xs text-slate-500 italic text-center py-2">まだ入退室の記録はありません</p>
        ) : (
          events.map((e) => (
            <div key={e.id} className="flex items-center gap-2 text-xs">
              {e.kind === "leave" ? (
                <ArrowLeftStartOnRectangleIcon className="w-4 h-4 shrink-0 text-rose-400" aria-hidden="true" />
              ) : (
                <ArrowRightEndOnRectangleIcon className="w-4 h-4 shrink-0 text-emerald-400" aria-hidden="true" />
              )}
              <Avatar src={e.profileImageUrl} className="w-5 h-5 rounded-full shrink-0" />
              <span className="text-slate-200 truncate min-w-0 flex-1">{e.name || "参加者"}</span>
              <span className="shrink-0 text-slate-400">{e.kind === "join" ? "入室" : "退室"}</span>
              {e.at && (
                <span className="shrink-0 text-slate-500 tabular-nums">
                  {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ホスト向けのタイトル編集フォーム。現在のタイトルと差分がない（または空）ときは
// 保存ボタンをグレーアウトして誤送信を防ぐ。currentName が変わったら入力値を同期する。
export function TitleEditor({ currentName, fetcher, saved }: { currentName: string; fetcher: ReturnType<typeof useFetcher<{ ok?: boolean; error?: string }>>; saved: boolean }) {
  const [value, setValue] = React.useState(currentName);
  // 保存反映後など、外部でタイトルが変わったら入力値を追従させる。
  React.useEffect(() => { setValue(currentName); }, [currentName]);
  const trimmed = value.trim();
  const isUnchanged = trimmed === currentName.trim();
  const isBusy = fetcher.state !== "idle";
  const disabled = isBusy || isUnchanged || trimmed === "";
  return (
    <fetcher.Form method="post" className="mt-1 flex flex-col gap-1.5 w-full sm:max-w-sm">
      <input type="hidden" name="intent" value="update-title" />
      <label className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
        <PencilSquareIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        タイトル（編集できます）
        {saved && (
          <span className="inline-flex items-center gap-1 text-emerald-400 normal-case tracking-normal transition-opacity"><CheckCircleIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />保存しました</span>
        )}
      </label>
      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <input
          name="name"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="min-w-0 text-lg sm:text-2xl font-extrabold bg-slate-900/60 border border-slate-600 rounded-lg px-3 py-1.5 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 w-full"
        />
        <button
          type="submit"
          disabled={disabled}
          className="w-full sm:w-auto shrink-0 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-600 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-bold px-4 py-2 rounded-lg transition-colors active:scale-[0.98]"
        >
          {isBusy ? "保存中..." : "保存"}
        </button>
      </div>
    </fetcher.Form>
  );
}

export function CloseRoomButton() {
  const navigation = useNavigation();
  const submit = useSubmit();
  const confirmDialog = useConfirm();
  const isSubmitting = navigation.state === "submitting";
  // 確認モーダルは非同期なので、既定の送信は止めておき、承諾されたときだけプログラムで送信する。
  const handleClose = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog("スペースを終了しますか？参加者は全員退出します。", { title: "スペースを閉じる", variant: "error", confirmLabel: "終了する" })) {
      submit(form);
    }
  };
  return (
    <Form method="post" onSubmit={handleClose}>
      <input type="hidden" name="intent" value="close-room" />
      <button disabled={isSubmitting} type="submit" className="text-xs bg-rose-600 hover:bg-rose-500 px-3 py-1 rounded text-white font-bold transition-colors">
        {isSubmitting ? "終了中..." : "スペースを閉じる"}
      </button>
    </Form>
  );
}

// 画面右上のトースト通知。6秒で自動消滅、×で手動クローズ。右からスライドインする。
export function ToastItem({ toast, onDismiss }: { toast: { id: string; message: string; emoji?: string }; onDismiss: (id: string) => void }) {
  const [show, setShow] = React.useState(false);
  React.useEffect(() => {
    setShow(true);
    const timer = setTimeout(() => onDismiss(toast.id), 6000);
    return () => clearTimeout(timer);
  }, [toast.id, onDismiss]);
  return (
    <div className={`flex items-center gap-2 w-max max-w-[calc(100vw-2rem)] bg-slate-800 border border-indigo-500/50 rounded-lg shadow-lg shadow-black/30 p-3 text-sm text-white transition-all duration-300 ${show ? "translate-x-0 opacity-100" : "translate-x-6 opacity-0"}`}>
      <span className={`font-emoji ${toast.emoji ? "text-2xl animate-bounce" : "text-base"} leading-none shrink-0`}>{toast.emoji ?? "🙋"}</span>
      <p className="flex-1 leading-snug">{toast.message}</p>
      <button type="button" onClick={() => onDismiss(toast.id)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
    </div>
  );
}

export function ToastContainer({ toasts, onDismiss }: { toasts: Array<{ id: string; message: string; emoji?: string }>; onDismiss: (id: string) => void }) {
  return (
    // fixed 配置は body の safe-area padding が効かないため、ここで env() を直接見る。
    <div className="fixed top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] z-100 flex flex-col items-end gap-2 max-w-[calc(100vw-2rem)] pointer-events-none">
      {toasts.map((t) => (
        <div key={t.id} className="pointer-events-auto">
          <ToastItem toast={t} onDismiss={onDismiss} />
        </div>
      ))}
    </div>
  );
}

// 📣 催促モーダル（ホスト向け）。申請者からの催促を画面中央に大きく表示し、
// その場で「承認」「拒否」できる。複数の催促が溜まっている場合は残件数も示す。
export function NudgeModal({
  nudge, remaining, onApprove, onDeny, onDismiss,
}: {
  nudge: { userId: string; userName?: string | null; profileImageUrl?: string | null };
  remaining: number;
  onApprove: () => void;
  onDeny: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="fixed inset-0 z-110 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto bg-slate-800 border-2 border-amber-500 rounded-2xl shadow-2xl shadow-amber-500/20 p-6 text-center animate-[pulse_1.5s_ease-in-out_infinite]">
        <BellAlertIcon className="w-10 h-10 mx-auto mb-2 text-amber-400" aria-hidden="true" />
        <h2 className="text-lg font-extrabold text-amber-400">入室の催促が届いています</h2>
        <div className="flex items-center justify-center gap-3 mt-4">
          <Avatar src={nudge.profileImageUrl} className="w-12 h-12 rounded-full object-cover border border-slate-600" />
          <div className="min-w-0 text-left">
            <p className="font-bold wrap-break-word">{nudge.userName || nudge.userId}</p>
            <p className="text-xs text-slate-400">さんが入室を待っています</p>
          </div>
        </div>
        {remaining > 0 && (
          <p className="text-[11px] text-amber-300 mt-3">ほかに {remaining} 件の催促があります</p>
        )}
        <div className="flex gap-3 mt-6">
          <button type="button" onClick={onApprove} className="flex-1 bg-emerald-600 hover:bg-emerald-500 py-3 rounded-xl font-bold transition-colors">承認する</button>
          <button type="button" onClick={onDeny} className="flex-1 bg-rose-800 hover:bg-rose-700 py-3 rounded-xl font-bold transition-colors">拒否する</button>
        </div>
        <button type="button" onClick={onDismiss} className="mt-3 text-xs text-slate-400 hover:text-white">あとで対応する（閉じる）</button>
      </div>
    </div>
  );
}

// 見出しクリックで開閉できるアコーディオン。grid-rows 0fr/1fr で滑らかに伸縮する。
export function AccordionPanel({ title, badges, defaultOpen = true, children }: { title: string; badges?: React.ReactNode; defaultOpen?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <div className="border-t border-slate-700 pt-3">
      {/* ヘッダーの当たり判定を上下に広げ(py-2)、一覧との間隔(mb-3)を空けることで、
          折りたたみ操作時にすぐ下の「退出させる」等のボタンを誤って押すのを防ぐ。 */}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="w-full flex items-center justify-between gap-2 -mt-1 mb-3 py-2 rounded hover:bg-slate-700/30 group">
        <h3 className="text-xs font-bold text-slate-400 group-hover:text-slate-200 transition-colors flex items-center">
          {title}
          {badges}
        </h3>
        <svg className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
        <div className="overflow-hidden">{children}</div>
      </div>
    </div>
  );
}
