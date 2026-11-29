// app/components/avatar.tsx
//
// 👤 プロフィールアイコン。読み込みに失敗したら既定アイコンへ差し替える。
//
// なぜ必要か: X のプロフィール画像 URL は画像そのものの ID を含むため、本人が X で画像を
// 差し替えると URL が変わり、**古い URL は 404 になる**。この URL はログイン時に取得した値を
// セッション（ゲストはこれだけ）・DB（User / AccessRequest / SpaceParticipant / HostFollow など）・
// LiveKit の participant metadata にスナップショットとして控えているので、差し替え後は
// 「古い URL を指したまま」になり、素の <img> だと壊れた画像（＝何も出ない）になる。
// 特にゲストは DB に行を持たず、更新の機会はセッションを作り直す再サインインだけなので目立つ。
//
// ここで拾えるのは「壊れた画像を出さない」ところまで。差し替え後の**新しい画像**が出るのは、
// 本人が再サインインしてスナップショットが更新された後になる。

import * as React from "react";

export const DEFAULT_AVATAR = "/default-avatar.svg";

export function Avatar({
  src,
  className,
  alt = "",
  title,
}: {
  src?: string | null;
  className?: string;
  alt?: string;
  title?: string;
}) {
  const [failed, setFailed] = React.useState(false);
  const ref = React.useRef<HTMLImageElement>(null);
  React.useEffect(() => {
    setFailed(false); // src が変わったら（別人の表示・スナップショット更新）もう一度試す
    // ⚠️ SSR された img は、ハイドレーションが終わる前に読み込みが失敗すると error イベントを
    //    取り逃す（onError が張られるのはハイドレーション時）。初回表示でこそ 404 が起きるので、
    //    マウント時に「読み込みは終わっているのに中身が無い」＝失敗を自分で見て拾う。
    const el = ref.current;
    if (el?.complete && el.naturalWidth === 0) setFailed(true);
  }, [src]);
  return (
    <img
      ref={ref}
      src={failed || !src ? DEFAULT_AVATAR : src}
      alt={alt}
      title={title}
      className={className}
      // 既定アイコン自体が失敗しても state は変わらないので、ここが無限ループになることはない。
      onError={() => setFailed(true)}
    />
  );
}
