ALTER TABLE "InventoryImportRun"
  ADD COLUMN "sourceModifiedAt" TIMESTAMP(3),
  ADD COLUMN "downloadedAt" TIMESTAMP(3),
  ADD COLUMN "validatedAt" TIMESTAMP(3);
