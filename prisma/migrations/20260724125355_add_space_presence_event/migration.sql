-- CreateTable
CREATE TABLE "SpacePresenceEvent" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "profileImageUrl" TEXT,
    "kind" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpacePresenceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SpacePresenceEvent_spaceId_at_idx" ON "SpacePresenceEvent"("spaceId", "at");

-- AddForeignKey
ALTER TABLE "SpacePresenceEvent" ADD CONSTRAINT "SpacePresenceEvent_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE CASCADE ON UPDATE CASCADE;
