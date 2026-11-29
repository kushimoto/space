-- CreateTable
CREATE TABLE "LogPreservationHold" (
    "id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'preservation',
    "requestedBy" TEXT,
    "targetFrom" TIMESTAMP(3),
    "targetTo" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "releasedAt" TIMESTAMP(3),
    "createdByAdminId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LogPreservationHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LogRetentionSweep" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "trigger" TEXT NOT NULL,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "policyJson" TEXT NOT NULL,
    "deletedIndices" TEXT[],
    "deletedDocs" INTEGER NOT NULL DEFAULT 0,
    "heldIndices" TEXT[],
    "presenceDeleted" INTEGER NOT NULL DEFAULT 0,
    "ok" BOOLEAN NOT NULL DEFAULT true,
    "error" TEXT,
    "adminId" TEXT,

    CONSTRAINT "LogRetentionSweep_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LogPreservationHold_expiresAt_idx" ON "LogPreservationHold"("expiresAt");

-- CreateIndex
CREATE INDEX "LogRetentionSweep_at_idx" ON "LogRetentionSweep"("at");
