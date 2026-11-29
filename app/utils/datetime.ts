// app/utils/datetime.ts
//
// 日時を JST 固定で整形する共通ユーティリティ。
// クライアント整形だと SSR/ハイドレーション不一致になるため、timeZone を明示して
// サーバー/クライアントで同一の文字列になるようにする。
// 従来は admin.tsx / admin.logs.tsx / account.tsx / spaces.$id.tsx に個別実装が散在していた。

/**
 * JST の暦日キー（"YYYY-MM-DD"）。日次カウンターの集計単位に使う。
 * サーバーのタイムゾーン設定に依存させないため JST=UTC+9 を固定で足して切り出す。
 */
export function jstDayKey(value: Date | string | number = new Date()): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function formatJst(
  value: Date | string | null | undefined,
  opts?: { seconds?: boolean }
): string {
  if (!value) return "";
  return new Date(value).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(opts?.seconds ? { second: "2-digit" as const } : {}),
  });
}
