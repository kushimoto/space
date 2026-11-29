-- CreateTable
CREATE TABLE "CustomEmojiRequest" (
    "id" TEXT NOT NULL,
    "suggestedName" TEXT,
    "mime" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "requesterXId" TEXT NOT NULL,
    "requesterName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomEmojiRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CustomEmojiRequest_requesterXId_idx" ON "CustomEmojiRequest"("requesterXId");
