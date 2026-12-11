-- closure-delivery: additive only. Provider (webhook / poll) evidence for lead deliveries.
-- No existing column changes type, no data is rewritten, nothing is dropped.

-- AlterTable
ALTER TABLE "LeadDeliveryRoute" ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "needsReviewAt" TIMESTAMP(3),
ADD COLUMN     "needsReviewReason" TEXT;

-- AlterTable
ALTER TABLE "LeadDelivery" ADD COLUMN     "providerEmailId" TEXT,
ADD COLUMN     "providerFailureReason" TEXT,
ADD COLUMN     "providerRetryCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "LeadDeliveryEvent" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'system',
ADD COLUMN     "providerEventId" TEXT;

-- CreateTable
CREATE TABLE "ProviderWebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "tenantId" TEXT,
    "deliveryId" TEXT,
    "outcome" TEXT NOT NULL,
    "detailCode" TEXT,
    "retryable" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "ProviderWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LeadDelivery_providerEmailId_idx" ON "LeadDelivery"("providerEmailId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderWebhookEvent_provider_eventId_key" ON "ProviderWebhookEvent"("provider", "eventId");

-- CreateIndex
CREATE INDEX "ProviderWebhookEvent_provider_receivedAt_idx" ON "ProviderWebhookEvent"("provider", "receivedAt");

-- CreateIndex
CREATE INDEX "ProviderWebhookEvent_outcome_receivedAt_idx" ON "ProviderWebhookEvent"("outcome", "receivedAt");

-- CreateIndex
CREATE INDEX "ProviderWebhookEvent_tenantId_deliveryId_idx" ON "ProviderWebhookEvent"("tenantId", "deliveryId");
