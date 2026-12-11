-- Test-traffic identification (write side) and cross-conversation lead dedupe.
-- Additive only: new nullable/defaulted columns and two new tables. No backfill — every
-- existing row stays real traffic (isSynthetic = false) unless an admin classifies it.

-- CreateEnum
CREATE TYPE "TestRunPurpose" AS ENUM ('EVALUATION', 'PRODUCTION_PROBE', 'QA', 'LOAD');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT,
ADD COLUMN "trafficClass" TEXT;

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT,
ADD COLUMN "dedupeFacts" JSONB,
ADD COLUMN "possibleDuplicateOfId" TEXT,
ADD COLUMN "duplicateHint" TEXT;

-- AlterTable
ALTER TABLE "LeadDelivery" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT;

-- AlterTable
ALTER TABLE "Escalation" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT;

-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT;

-- AlterTable
ALTER TABLE "AnalyticsEvent" ADD COLUMN "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "testRunId" TEXT;

-- CreateTable
CREATE TABLE "TestRun" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "purpose" "TestRunPurpose" NOT NULL,
    "tenantId" TEXT,
    "testLeadDestination" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" TEXT,

    CONSTRAINT "TestRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadEngagement" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT,
    "leadId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'SUPPRESSED_DUPLICATE',
    "reason" TEXT NOT NULL,
    "matchedOn" TEXT NOT NULL,
    "summary" TEXT,
    "snapshot" JSONB,
    "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
    "resolution" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,
    "resultLeadId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeadEngagement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TestRun_tenantId_createdAt_idx" ON "TestRun"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "LeadEngagement_tenantId_conversationId_leadId_key" ON "LeadEngagement"("tenantId", "conversationId", "leadId");

-- CreateIndex
CREATE INDEX "LeadEngagement_tenantId_resolution_createdAt_idx" ON "LeadEngagement"("tenantId", "resolution", "createdAt");

-- CreateIndex
CREATE INDEX "LeadEngagement_leadId_idx" ON "LeadEngagement"("leadId");

-- CreateIndex
CREATE INDEX "LeadEngagement_conversationId_idx" ON "LeadEngagement"("conversationId");

-- AddForeignKey
ALTER TABLE "LeadEngagement" ADD CONSTRAINT "LeadEngagement_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
