// app/utils/message-format.ts
//
// スペース画面のメッセージ/時間表示に使う純粋関数。ルート本体（spaces.$id.tsx）から
// 切り出してテスト可能にしたもの。ここに置くのは副作用のない関数のみ
// （makeMsgId は Date.now()/Math.random() を使うため対象外）。

// 秒数を H:MM:SS / MM:SS 形式に整形する。
export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

// メッセージID。Date.now() だけだと同一ミリ秒で衝突し、id名寄せマージで別発言が1つに
// 潰れて消える。乱数を付与して一意にする。（純粋ではないが message 生成の一部としてここに置く）
export function makeMsgId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

// メッセージの整列比較。timestamp はミリ秒精度のため同時刻で同順位になりうる。
// その場合に入力配列（＝履歴応答者のスナップショット順）へ依存すると端末ごとに並びが前後するので、
// 全端末で同一な id を第2キーにして決定的な全順序を与え、順番が入れ替わらないようにする。
export function compareMessages(a: any, b: any): number {
  const t = String(a.timestamp || "").localeCompare(String(b.timestamp || ""));
  if (t !== 0) return t;
  return String(a.id || "").localeCompare(String(b.id || ""));
}
