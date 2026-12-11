-- Additive only: one nullable column on PartsInquiry and three new tables
-- (connector receipts, BDC workflow runs, service inquiries). No data changes, no drops.

-- AlterTable
ALTER TABLE "PartsInquiry" ADD COLUMN     "routingState" TEXT;

-- CreateTable
CREATE TABLE "CrmConnectorReceipt" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "connectorKey" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "statusLabel" TEXT NOT NULL,
    "providerReference" TEXT,
    "reason" TEXT,
    "evidenceSource" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "reconcileRetries" INTEGER NOT NULL DEFAULT 0,
    "receipt" JSONB NOT NULL,
    "data" JSONB,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmConnectorReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmWfWorkflowRun" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "department" TEXT NOT NULL,
    "workflowKey" TEXT NOT NULL,
    "connectorKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "intake" JSONB NOT NULL,
    "lookup" JSONB,
    "draft" JSONB,
    "steps" JSONB NOT NULL,
    "blockedReason" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmWfWorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceInquiry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT,
    "conversationId" TEXT,
    "concern" TEXT NOT NULL,
    "vin" TEXT,
    "vehicleYear" INTEGER,
    "vehicleMake" TEXT,
    "vehicleModel" TEXT,
    "preferredTime" TEXT,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "customerEmail" TEXT,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "routingState" TEXT NOT NULL DEFAULT 'UNROUTED',
    "routingReason" TEXT,
    "provenance" JSONB,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceInquiry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CrmConnectorReceipt_tenantId_locationId_connectorKey_operation_idempotencyKey_key" ON "CrmConnectorReceipt"("tenantId", "locationId", "connectorKey", "operation", "idempotencyKey");

-- CreateIndex
CREATE INDEX "CrmConnectorReceipt_tenantId_locationId_status_idx" ON "CrmConnectorReceipt"("tenantId", "locationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CrmWfWorkflowRun_tenantId_idempotencyKey_key" ON "CrmWfWorkflowRun"("tenantId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "CrmWfWorkflowRun_tenantId_locationId_status_idx" ON "CrmWfWorkflowRun"("tenantId", "locationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceInquiry_tenantId_idempotencyKey_key" ON "ServiceInquiry"("tenantId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ServiceInquiry_tenantId_locationId_status_idx" ON "ServiceInquiry"("tenantId", "locationId", "status");

-- CreateIndex
CREATE INDEX "ServiceInquiry_conversationId_idx" ON "ServiceInquiry"("conversationId");
