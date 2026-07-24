// app/utils/datetime.ts
//
// 日時を JST 固定で整形する共通ユーティリティ。
// クライアント整形だと SSR/ハイドレーション不一致になるため、timeZone を明示して
// サーバー/クライアントで同一の文字列になるようにする。
// 従来は admin.tsx / admin.logs.tsx / account.tsx / spaces.$id.tsx に個別実装が散在していた。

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
