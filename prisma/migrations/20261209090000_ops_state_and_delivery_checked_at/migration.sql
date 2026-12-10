-- Additive: one nullable column on LeadDelivery (delivery-monitor rotation) and one new
-- key/value table for worker liveness, monitor state and alert cooldowns. No data changes.
-- AlterTable
ALTER TABLE "LeadDelivery" ADD COLUMN     "providerCheckedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OpsState" (
    "key" TEXT NOT NULL,
    "value" JSONB,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsState_pkey" PRIMARY KEY ("key")
);
