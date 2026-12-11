-- Additive only: new nullable/defaulted columns on "Escalation" and seven new tables for the
-- handoff queue (events, recipients, notifications) and the internal alert system (alerts,
-- deliveries, destinations, per-user read cursor). Nothing is dropped or rewritten.
--
-- Existing escalation rows keep their status, urgency, summary, metadata, conversation link and
-- timestamps exactly. They receive only neutral defaults: department GENERAL, priority NORMAL,
-- notificationStatus NOT_SENT, no SLA (slaDueAt NULL, so none is retroactively "breached"),
-- needsManagerReview false. The single backfill below records WHY nothing was sent. No row is
-- closed, acknowledged or notified by this migration.
-- CreateEnum
CREATE TYPE "EscalationDepartment" AS ENUM ('SALES', 'SERVICE', 'PARTS', 'GENERAL');

-- CreateEnum
CREATE TYPE "EscalationPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "EscalationNotificationStatus" AS ENUM ('NOT_SENT', 'QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'SUPPRESSED');

-- AlterTable
ALTER TABLE "Escalation" ADD COLUMN     "acknowledgedAt" TIMESTAMP(3),
ADD COLUMN     "acknowledgedById" TEXT,
ADD COLUMN     "assignedUserId" TEXT,
ADD COLUMN     "department" "EscalationDepartment" NOT NULL DEFAULT 'GENERAL',
ADD COLUMN     "needsManagerReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notificationReason" TEXT,
ADD COLUMN     "notificationStatus" "EscalationNotificationStatus" NOT NULL DEFAULT 'NOT_SENT',
ADD COLUMN     "notificationUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "priority" "EscalationPriority" NOT NULL DEFAULT 'NORMAL',
ADD COLUMN     "reasonCategory" TEXT,
ADD COLUMN     "resolutionNote" TEXT,
ADD COLUMN     "resolvedById" TEXT,
ADD COLUMN     "reviewFlaggedAt" TIMESTAMP(3),
ADD COLUMN     "slaBreachedAt" TIMESTAMP(3),
ADD COLUMN     "slaDueAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "EscalationEvent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "escalationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "actorUserId" TEXT,
    "fromValue" TEXT,
    "toValue" TEXT,
    "note" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EscalationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EscalationRecipient" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT,
    "department" "EscalationDepartment",
    "channel" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "label" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscalationRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EscalationNotification" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "escalationId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastErrorClass" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscalationNotification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsAlert" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT,
    "code" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'watchdog',
    "tenantId" TEXT,
    "locationId" TEXT,
    "subject" TEXT NOT NULL DEFAULT '',
    "summary" TEXT NOT NULL,
    "details" JSONB,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastNotifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "occurrenceCount" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "acknowledgedBy" TEXT,
    "acknowledgedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "resolutionNote" TEXT,
    "autoRecovered" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpsAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsAlertDelivery" (
    "id" TEXT NOT NULL,
    "alertId" TEXT NOT NULL,
    "destinationType" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'ALERT',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastErrorClass" TEXT,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpsAlertDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsAlertDestination" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "type" TEXT NOT NULL DEFAULT 'WEBHOOK',
    "label" TEXT NOT NULL,
    "urlEnc" JSONB NOT NULL,
    "urlHost" TEXT NOT NULL,
    "signingSecretEnc" JSONB NOT NULL,
    "minSeverity" TEXT NOT NULL DEFAULT 'WARN',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedBy" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "lastTestAt" TIMESTAMP(3),
    "lastTestOk" BOOLEAN,
    "lastTestErrorClass" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpsAlertDestination_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsAlertUserState" (
    "userId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsAlertUserState_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE INDEX "EscalationEvent_escalationId_createdAt_idx" ON "EscalationEvent"("escalationId", "createdAt");

-- CreateIndex
CREATE INDEX "EscalationEvent_tenantId_createdAt_idx" ON "EscalationEvent"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "EscalationRecipient_tenantId_locationId_department_idx" ON "EscalationRecipient"("tenantId", "locationId", "department");

-- CreateIndex
CREATE INDEX "EscalationNotification_status_nextAttemptAt_idx" ON "EscalationNotification"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "EscalationNotification_escalationId_recipientId_key" ON "EscalationNotification"("escalationId", "recipientId");

-- CreateIndex
CREATE UNIQUE INDEX "OpsAlert_dedupeKey_key" ON "OpsAlert"("dedupeKey");

-- CreateIndex
CREATE INDEX "OpsAlert_tenantId_status_lastSeenAt_idx" ON "OpsAlert"("tenantId", "status", "lastSeenAt");

-- CreateIndex
CREATE INDEX "OpsAlert_status_lastSeenAt_idx" ON "OpsAlert"("status", "lastSeenAt");

-- CreateIndex
CREATE INDEX "OpsAlert_code_idx" ON "OpsAlert"("code");

-- CreateIndex
CREATE INDEX "OpsAlertDelivery_alertId_idx" ON "OpsAlertDelivery"("alertId");

-- CreateIndex
CREATE INDEX "OpsAlertDelivery_status_nextAttemptAt_idx" ON "OpsAlertDelivery"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "OpsAlertDestination_tenantId_idx" ON "OpsAlertDestination"("tenantId");

-- CreateIndex
CREATE INDEX "Escalation_tenantId_needsManagerReview_status_idx" ON "Escalation"("tenantId", "needsManagerReview", "status");

-- AddForeignKey
ALTER TABLE "EscalationEvent" ADD CONSTRAINT "EscalationEvent_escalationId_fkey" FOREIGN KEY ("escalationId") REFERENCES "Escalation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EscalationNotification" ADD CONSTRAINT "EscalationNotification_escalationId_fkey" FOREIGN KEY ("escalationId") REFERENCES "Escalation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsAlertDelivery" ADD CONSTRAINT "OpsAlertDelivery_alertId_fkey" FOREIGN KEY ("alertId") REFERENCES "OpsAlert"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill (reason text only; "updatedAt" is left untouched on purpose).
UPDATE "Escalation"
   SET "notificationReason" = 'no_recipient_configured'
 WHERE "notifiedAt" IS NULL AND "notificationReason" IS NULL;

-- Rows the legacy CRM webhook did accept are recorded as such rather than as NOT_SENT.
UPDATE "Escalation"
   SET "notificationStatus" = 'SENT', "notificationReason" = 'legacy_crm_webhook'
 WHERE "notifiedAt" IS NOT NULL AND "notificationReason" IS NULL;

-- Open handoffs that were never sent become an internal review queue. No notification is sent.
UPDATE "Escalation"
   SET "needsManagerReview" = true,
       "reviewFlaggedAt" = CURRENT_TIMESTAMP,
       "notificationStatus" = 'SUPPRESSED',
       "notificationReason" = 'historical_item_awaiting_manager_review'
 WHERE "status" IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
   AND "notifiedAt" IS NULL;
