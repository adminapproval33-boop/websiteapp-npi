-- AlterTable
ALTER TABLE "maintenance_logs" ADD COLUMN     "department" TEXT,
ADD COLUMN     "iuPlant" TEXT,
ADD COLUMN     "location" TEXT,
ADD COLUMN     "componentSubAsset" TEXT,
ADD COLUMN     "category" TEXT,
ADD COLUMN     "problemTitle" TEXT,
ADD COLUMN     "impact" TEXT,
ADD COLUMN     "failureType" TEXT,
ADD COLUMN     "productionStop" BOOLEAN,
ADD COLUMN     "failureStart" TIMESTAMP(3),
ADD COLUMN     "failureMode" TEXT,
ADD COLUMN     "runningHourAtFailure" TEXT;
