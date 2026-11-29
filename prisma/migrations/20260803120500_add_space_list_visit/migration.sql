-- CreateTable
CREATE TABLE "SpaceListVisit" (
    "id" TEXT NOT NULL,
    "xId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "visits" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpaceListVisit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SpaceListVisit_lastSeenAt_idx" ON "SpaceListVisit"("lastSeenAt");

-- CreateIndex
CREATE INDEX "SpaceListVisit_day_idx" ON "SpaceListVisit"("day");

-- CreateIndex
CREATE UNIQUE INDEX "SpaceListVisit_xId_day_key" ON "SpaceListVisit"("xId", "day");

-- AlterTable
ALTER TABLE "LogRetentionSweep" ADD COLUMN     "visitsDeleted" INTEGER NOT NULL DEFAULT 0;
