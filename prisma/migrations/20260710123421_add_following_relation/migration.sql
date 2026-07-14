/*
  Warnings:

  - You are about to drop the column `followingXIds` on the `User` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[username]` on the table `User` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "User" DROP COLUMN "followingXIds",
ADD COLUMN     "followingUpdatedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "XFollowing" (
    "id" TEXT NOT NULL,
    "hostXId" TEXT NOT NULL,
    "targetXId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "XFollowing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Space" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Space_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "XFollowing_hostXId_idx" ON "XFollowing"("hostXId");

-- CreateIndex
CREATE UNIQUE INDEX "XFollowing_hostXId_targetXId_key" ON "XFollowing"("hostXId", "targetXId");

-- CreateIndex
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

-- AddForeignKey
ALTER TABLE "XFollowing" ADD CONSTRAINT "XFollowing_hostXId_fkey" FOREIGN KEY ("hostXId") REFERENCES "User"("xId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Space" ADD CONSTRAINT "Space_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
