-- AlterTable
-- 入室申請の「催促」機能: 申請者が催促した日時(remindedAt)と、申請の作成/更新日時を追加する。
-- 既存行には現在時刻をデフォルトで入れておく（申請からの経過秒の基準に使うため）。
ALTER TABLE "SpaceAccess" ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "remindedAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
