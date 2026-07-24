-- AlterTable
ALTER TABLE "PushSubscription" ADD COLUMN     "xId" TEXT;

-- CreateTable
CREATE TABLE "NotifyFollow" (
    "id" TEXT NOT NULL,
    "followerXId" TEXT NOT NULL,
    "hostXId" TEXT NOT NULL,
    "hostName" TEXT,
    "hostUsername" TEXT,
    "hostProfileImageUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotifyFollow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotifyFollow_hostXId_idx" ON "NotifyFollow"("hostXId");

-- CreateIndex
CREATE INDEX "NotifyFollow_followerXId_idx" ON "NotifyFollow"("followerXId");

-- CreateIndex
CREATE UNIQUE INDEX "NotifyFollow_followerXId_hostXId_key" ON "NotifyFollow"("followerXId", "hostXId");

-- CreateIndex
CREATE INDEX "PushSubscription_xId_idx" ON "PushSubscription"("xId");
