import { useEffect, useState } from "react";
import { useNavigation } from "react-router";

// 一瞬で終わる遷移でスピナーがちらつかないよう、この時間を超えて待たされたときだけ表示する。
const SHOW_DELAY_MS = 150;

/**
 * ページ遷移（リンク・フォーム送信によるローダー/アクションの待ち）のあいだ、
 * 画面中央に読み込み中のスピナーを出す。全ルート共通なので root.tsx に 1 つだけ置く。
 */
export function NavigationProgress() {
  const navigation = useNavigation();
  const isNavigating = navigation.state !== "idle";
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!isNavigating) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isNavigating]);

  if (!visible) return null;

  return (
    // 画面全体を暗くして読み込み中を強調する。見た目だけで、操作は妨げない（pointer-events-none）。
    <div
      role="status"
      aria-label="ページを読み込み中"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/60 pointer-events-none"
    >
      <div className="rounded-2xl bg-slate-800/90 p-4 shadow-2xl ring-1 ring-white/10">
        <div className="h-8 w-8 rounded-full border-4 border-indigo-400 border-t-transparent animate-spin" />
      </div>
    </div>
  );
}
