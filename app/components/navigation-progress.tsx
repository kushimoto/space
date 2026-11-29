import { useEffect, useState } from "react";
import { useNavigation } from "react-router";

// 一瞬で終わる遷移でバーがちらつかないよう、この時間を超えて待たされたときだけ表示する。
const SHOW_DELAY_MS = 150;

/**
 * ページ遷移（リンク・フォーム送信によるローダー/アクションの待ち）のあいだ、
 * 画面上端に読み込み中のバーを出す。全ルート共通なので root.tsx に 1 つだけ置く。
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
    <div
      role="progressbar"
      aria-label="ページを読み込み中"
      aria-busy="true"
      // body の safe-area 余白は position:fixed に効かないので、ノッチの下に来るよう直接指定する。
      className="fixed inset-x-0 top-[env(safe-area-inset-top)] z-[100] h-[3px] overflow-hidden bg-indigo-500/20 pointer-events-none"
    >
      <div className="h-full w-2/5 rounded-full bg-indigo-400 shadow-[0_0_8px_rgb(129_140_248/0.8)] animate-nav-progress motion-reduce:w-full motion-reduce:animate-pulse" />
    </div>
  );
}
