-- AlterTable
ALTER TABLE "Space" ADD COLUMN     "isApprovalRequired" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "SpaceAccess" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL,

    CONSTRAINT "SpaceAccess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SpaceAccess_spaceId_userId_key" ON "SpaceAccess"("spaceId", "userId");

-- AddForeignKey
ALTER TABLE "SpaceAccess" ADD CONSTRAINT "SpaceAccess_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE CASCADE ON UPDATE CASCADE;
