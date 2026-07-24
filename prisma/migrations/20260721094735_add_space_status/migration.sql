-- AlterTable
ALTER TABLE "Space" ADD COLUMN     "endedAt" TIMESTAMP(3),
ADD COLUMN     "totalParticipants" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "SpaceParticipant" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "profileImageUrl" TEXT,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpaceParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SpaceParticipant_spaceId_idx" ON "SpaceParticipant"("spaceId");

-- CreateIndex
CREATE UNIQUE INDEX "SpaceParticipant_spaceId_userId_key" ON "SpaceParticipant"("spaceId", "userId");

-- AddForeignKey
ALTER TABLE "SpaceParticipant" ADD CONSTRAINT "SpaceParticipant_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE CASCADE ON UPDATE CASCADE;
