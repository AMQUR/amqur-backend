-- Additive only: field-level inventory verification. No existing column or row is changed;
-- rows are backfilled by the next import cycle or the admin recompute endpoint.
ALTER TABLE "Vehicle"
  ADD COLUMN "fieldVerification" JSONB,
  ADD COLUMN "reconciliationStatus" TEXT,
  ADD COLUMN "lifecycleState" TEXT,
  ADD COLUMN "consecutiveAbsences" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "feedObserved" JSONB;

ALTER TABLE "InventoryImportRun"
  ADD COLUMN "headerColumns" JSONB;
