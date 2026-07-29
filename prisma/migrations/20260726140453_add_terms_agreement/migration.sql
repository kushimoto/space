-- AlterTable
ALTER TABLE "EmailVerification" ADD COLUMN     "agreedAt" TIMESTAMP(3),
ADD COLUMN     "agreedTermsVersion" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "agreedAt" TIMESTAMP(3),
ADD COLUMN     "agreedTermsVersion" TEXT;
