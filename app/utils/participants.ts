// app/utils/participants.ts
//
// 参加者 identity に関する共通判定（サーバー・クライアント双方から使う）。

/** 管理者が確認のために入室するときの LiveKit identity の接頭辞（`__admin_<adminId>`）。 */
export const ADMIN_IDENTITY_PREFIX = "__admin_";

/** その identity が「確認のために入室した管理者」のものか。 */
export function isAdminIdentity(identity: string | null | undefined): boolean {
  return !!identity && identity.startsWith(ADMIN_IDENTITY_PREFIX);
}

/** 参加者一覧などで管理者に表示する名前。 */
export const ADMIN_DISPLAY_NAME = "管理者（確認中）";
