-- Client configuration (src/client-config). ADDITIVE ONLY: seven new tables, no existing table
-- or column is altered or dropped. The data steps below are idempotent (ON CONFLICT DO NOTHING)
-- and only insert for rows that already exist, so this is safe on an empty database and on a
-- database that already holds the five live dealerships.

CREATE TABLE "ClientProfile" (
    "id" TEXT NOT NULL,
    "dealerGroupId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ClientProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ClientProfile_dealerGroupId_key" ON "ClientProfile"("dealerGroupId");

CREATE TABLE "DealershipProfile" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT,
    "rooftopId" TEXT NOT NULL,
    "sourceRecordId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "sideOfTown" TEXT NOT NULL DEFAULT '',
    "brands" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "address" TEXT NOT NULL DEFAULT '',
    "websitePlatform" TEXT NOT NULL DEFAULT '',
    "links" JSONB NOT NULL DEFAULT '{}',
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "asOf" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DealershipProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DealershipProfile_tenantId_key" ON "DealershipProfile"("tenantId");
CREATE INDEX "DealershipProfile_rooftopId_idx" ON "DealershipProfile"("rooftopId");

CREATE TABLE "WebsiteOrigin" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WebsiteOrigin_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WebsiteOrigin_tenantId_origin_key" ON "WebsiteOrigin"("tenantId", "origin");

CREATE TABLE "InventoryFeedAssignment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'VAUTO_SFTP',
    "sourceKey" TEXT NOT NULL,
    "dealerId" TEXT NOT NULL,
    "remoteDir" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InventoryFeedAssignment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InventoryFeedAssignment_provider_sourceKey_key" ON "InventoryFeedAssignment"("provider", "sourceKey");
CREATE UNIQUE INDEX "InventoryFeedAssignment_provider_remoteDir_key" ON "InventoryFeedAssignment"("provider", "remoteDir");
CREATE INDEX "InventoryFeedAssignment_tenantId_idx" ON "InventoryFeedAssignment"("tenantId");

CREATE TABLE "DepartmentConfig" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "department" TEXT NOT NULL,
    "phone" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "rooftopId" TEXT,
    "sourceRecordId" TEXT,
    "source" TEXT,
    "asOf" TEXT,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DepartmentConfig_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DepartmentConfig_tenantId_locationId_department_key" ON "DepartmentConfig"("tenantId", "locationId", "department");

CREATE TABLE "HandoffRecipient" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "department" TEXT NOT NULL DEFAULT 'ALL',
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "label" TEXT,
    "destinationCiphertext" TEXT NOT NULL,
    "destinationIv" TEXT NOT NULL,
    "destinationAuthTag" TEXT NOT NULL,
    "destinationFingerprint" TEXT NOT NULL,
    "destinationMasked" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationEvidence" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "HandoffRecipient_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "HandoffRecipient_tenantId_locationId_department_destination_key" ON "HandoffRecipient"("tenantId", "locationId", "department", "destinationFingerprint");
CREATE INDEX "HandoffRecipient_tenantId_locationId_idx" ON "HandoffRecipient"("tenantId", "locationId");

CREATE TABLE "ConfigAudit" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "dealerGroupId" TEXT,
    "actorUserId" TEXT,
    "actorRole" TEXT,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "action" TEXT NOT NULL,
    "changes" JSONB NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConfigAudit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ConfigAudit_tenantId_createdAt_idx" ON "ConfigAudit"("tenantId", "createdAt");
CREATE INDEX "ConfigAudit_dealerGroupId_createdAt_idx" ON "ConfigAudit"("dealerGroupId", "createdAt");
CREATE INDEX "ConfigAudit_entity_entityId_idx" ON "ConfigAudit"("entity", "entityId");

-- ── Backfill 1: one ClientProfile per existing dealer group.
INSERT INTO "ClientProfile" ("id", "dealerGroupId", "status", "createdAt", "updatedAt")
SELECT 'cprof_' || md5(g."id"), g."id", 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "DealerGroup" g
ON CONFLICT ("dealerGroupId") DO NOTHING;

-- ── Backfill 2: managed rows for the widget origins already allowed per tenant.
INSERT INTO "WebsiteOrigin" ("id", "tenantId", "origin", "enabled", "createdAt", "updatedAt")
SELECT 'worg_' || md5(t."id" || ':' || o.origin), t."id", o.origin, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t
CROSS JOIN LATERAL (
    SELECT DISTINCT lower(btrim(x)) AS origin
    FROM unnest(string_to_array(coalesce(t."allowedOrigins", ''), ',')) AS x
) o
WHERE o.origin <> ''
ON CONFLICT ("tenantId", "origin") DO NOTHING;

-- ── Backfill 3: the dealer directory, department phones and vAuto feed map exactly as they
-- were hard-coded (generated by src/client-config/dial-defaults.ts; a unit test asserts this
-- block equals the generator output).
-- BEGIN DIAL SEED
INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")
SELECT 'dprof_' || md5(t."id"), t."id", (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1), 'chevy', 'chevy', 'Dial Chevy of Chicago', 'South Side', ARRAY['Chevrolet']::TEXT[], '6603 S Western Ave, Chicago, IL 60636', 'DealerOn', '{"home":"https://www.dialchevy.com/","newInventory":"https://www.dialchevy.com/searchnew.aspx","usedInventory":"https://www.dialchevy.com/searchused.aspx","specials":"https://www.dialchevy.com/new-specials.html","serviceDepartment":"https://www.dialchevy.com/service","scheduleService":"https://www.dialchevy.com/serviceappmt.aspx","parts":"https://www.dialchevy.com/orderparts.aspx","finance":"https://www.dialchevy.com/preapproved.aspx","tradeValue":"https://www.dialchevy.com/trade.aspx","contact":"https://www.dialchevy.com/contact-us.html","directions":"https://www.dialchevy.com/hours.aspx"}'::jsonb, ARRAY[]::TEXT[], 0, 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT ("tenantId") DO NOTHING;
INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")
SELECT 'dprof_' || md5(t."id"), t."id", (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1), 'nissan', 'nissan', 'Dial Nissan of Chicago', 'South Side', ARRAY['Nissan']::TEXT[], '7410 S Western Ave, Chicago, IL 60636', 'Team Velocity Apollo', '{"home":"https://www.dialnissan.com/","newInventory":"https://www.dialnissan.com/inventory/new","usedInventory":"https://www.dialnissan.com/inventory/used","certifiedInventory":"https://www.dialnissan.com/inventory/cpo","specials":"https://www.dialnissan.com/specials/vehicle-specials","serviceDepartment":"https://www.dialnissan.com/service-department","scheduleService":"https://www.dialdifference.com/service/dial-nissan","parts":"https://www.dialnissan.com/parts-department","finance":"https://www.dialnissan.com/getfinancing","tradeValue":"https://www.dialnissan.com/shopperwizard/mytradevalue","contact":"https://www.dialnissan.com/contactus","directions":"https://www.dialnissan.com/get-directions"}'::jsonb, ARRAY[]::TEXT[], 1, 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT ("tenantId") DO NOTHING;
INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")
SELECT 'dprof_' || md5(t."id"), t."id", (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1), 'infiniti', 'infiniti', 'INFINITI of Chicago', 'Near South Side', ARRAY['INFINITI']::TEXT[], '2711 S State St, Chicago, IL 60616', 'Team Velocity Apollo', '{"home":"https://www.infinitichicago.com/","newInventory":"https://www.infinitichicago.com/inventory/new","usedInventory":"https://www.infinitichicago.com/inventory/used","certifiedInventory":"https://www.infinitichicago.com/inventory/cpo","specials":"https://www.infinitichicago.com/specials/vehicle-specials","serviceDepartment":"https://www.infinitichicago.com/service-department","scheduleService":"https://www.dialdifference.com/service/infiniti-chicago","parts":"https://www.infinitichicago.com/parts-department","finance":"https://www.infinitichicago.com/getfinancing","tradeValue":"https://www.infinitichicago.com/shopperwizard/mytradevalue","contact":"https://www.infinitichicago.com/contactus","directions":"https://www.infinitichicago.com/get-directions"}'::jsonb, ARRAY[]::TEXT[], 2, 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT ("tenantId") DO NOTHING;
INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")
SELECT 'dprof_' || md5(t."id"), t."id", (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1), 'cdjr-south', 'cdjr-south', 'Dial Chrysler Dodge Jeep Ram of Chicago', 'South Side', ARRAY['Ram', 'Dodge', 'Chrysler', 'Jeep']::TEXT[], '7340 S Western Ave, Chicago, IL 60636', 'Team Velocity Apollo', '{"home":"https://www.dialjeep.com/","newInventory":"https://www.dialjeep.com/inventory/new","usedInventory":"https://www.dialjeep.com/inventory/used","certifiedInventory":"https://www.dialjeep.com/inventory/cpo","specials":"https://www.dialjeep.com/specials/vehicle-specials","serviceDepartment":"https://www.dialjeep.com/service-department","scheduleService":"https://www.dialdifference.com/service/dial-cdjr-south","parts":"https://www.dialjeep.com/parts-department","finance":"https://www.dialjeep.com/getfinancing","tradeValue":"https://www.dialjeep.com/shopperwizard/mytradevalue","contact":"https://www.dialjeep.com/contactus","directions":"https://www.dialjeep.com/get-directions"}'::jsonb, ARRAY[]::TEXT[], 3, 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT ("tenantId") DO NOTHING;
INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")
SELECT 'dprof_' || md5(t."id"), t."id", (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1), 'cdjr-north', 'cdjr-north', 'Jeep of Chicago', 'North Side', ARRAY['Jeep', 'Ram', 'Dodge', 'Chrysler']::TEXT[], '5950 N Western Ave, Chicago, IL 60659', 'Team Velocity Apollo', '{"home":"https://www.jeepofchicago.com/","newInventory":"https://www.jeepofchicago.com/inventory/new","usedInventory":"https://www.jeepofchicago.com/inventory/used","certifiedInventory":"https://www.jeepofchicago.com/inventory/cpo","specials":"https://www.jeepofchicago.com/specials/vehicle-specials","serviceDepartment":"https://www.jeepofchicago.com/service-department","scheduleService":"https://www.jeepofchicago.com/scheduleservice","parts":"https://www.jeepofchicago.com/parts-department","finance":"https://www.jeepofchicago.com/getfinancing","tradeValue":"https://www.jeepofchicago.com/shopperwizard/mytradevalue","contact":"https://www.jeepofchicago.com/contactus","directions":"https://www.jeepofchicago.com/get-directions"}'::jsonb, ARRAY[]::TEXT[], 4, 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT ("tenantId") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SALES'), t."id", loc."id", 'SALES', '773-423-3000', true, 'chevy', 'chevy', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SERVICE'), t."id", loc."id", 'SERVICE', '773-423-3002', true, 'chevy', 'chevy', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'PARTS'), t."id", loc."id", 'PARTS', '773-423-3003', true, 'chevy', 'chevy', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SALES'), t."id", loc."id", 'SALES', '773-776-8200', true, 'nissan', 'nissan', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SERVICE'), t."id", loc."id", 'SERVICE', '773-776-9045', true, 'nissan', 'nissan', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'PARTS'), t."id", loc."id", 'PARTS', '773-776-9056', true, 'nissan', 'nissan', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SALES'), t."id", loc."id", 'SALES', '312-476-8000', true, 'infiniti', 'infiniti', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SERVICE'), t."id", loc."id", 'SERVICE', '312-476-8020', true, 'infiniti', 'infiniti', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'PARTS'), t."id", loc."id", 'PARTS', '312-476-8025', true, 'infiniti', 'infiniti', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SALES'), t."id", loc."id", 'SALES', '773-476-7800', true, 'cdjr-south', 'cdjr-south', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SERVICE'), t."id", loc."id", 'SERVICE', '773-476-7802', true, 'cdjr-south', 'cdjr-south', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'PARTS'), t."id", loc."id", 'PARTS', '773-476-7729', true, 'cdjr-south', 'cdjr-south', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SALES'), t."id", loc."id", 'SALES', '773-334-3400', true, 'cdjr-north', 'cdjr-north', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'SERVICE'), t."id", loc."id", 'SERVICE', '773-828-1050', true, 'cdjr-north', 'cdjr-north', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")
SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || 'PARTS'), t."id", loc."id", 'PARTS', '773-828-9952', true, 'cdjr-north', 'cdjr-north', 'dial-auto-group-platform/src/stores/config.ts', '2026-11-12', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."id" = (SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1) WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:chevy/new'), t."id", loc."id", 'VAUTO_SFTP', 'chevy/new', 'dial_chevrolet_new', '/chevy/new', 'new', 'Dial Chevy of Chicago — New', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:chevy/used'), t."id", loc."id", 'VAUTO_SFTP', 'chevy/used', 'dial_chevrolet_used', '/chevy/used', 'used', 'Dial Chevy of Chicago — Used', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-chevy-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:nissan/new'), t."id", loc."id", 'VAUTO_SFTP', 'nissan/new', 'dial_nissan_new', '/nissan/new', 'new', 'Dial Nissan of Chicago — New', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:nissan/used'), t."id", loc."id", 'VAUTO_SFTP', 'nissan/used', 'dial_nissan_used', '/nissan/used', 'used', 'Dial Nissan of Chicago — Used', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-nissan-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:infiniti/new'), t."id", loc."id", 'VAUTO_SFTP', 'infiniti/new', 'infiniti_chicago_new', '/infiniti/new', 'new', 'INFINITI of Chicago — New', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:infiniti/used'), t."id", loc."id", 'VAUTO_SFTP', 'infiniti/used', 'infiniti_chicago_used', '/infiniti/used', 'used', 'INFINITI of Chicago — Used', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'infiniti-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:cdjr_south/new'), t."id", loc."id", 'VAUTO_SFTP', 'cdjr_south/new', 'dial_cdjr_new', '/cdjr_south/new', 'new', 'Dial CDJR South — New', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:cdjr_south/used'), t."id", loc."id", 'VAUTO_SFTP', 'cdjr_south/used', 'dial_cdjr_used', '/cdjr_south/used', 'used', 'Dial CDJR South — Used', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'dial-cdjr-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:jeep_north/new'), t."id", loc."id", 'VAUTO_SFTP', 'jeep_north/new', 'jeep_of_chicago_new', '/jeep_north/new', 'new', 'Jeep of Chicago North — New', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT DO NOTHING;
INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")
SELECT 'feed_' || md5('VAUTO_SFTP:jeep_north/used'), t."id", loc."id", 'VAUTO_SFTP', 'jeep_north/used', 'jeep_of_chicago_used', '/jeep_north/used', 'used', 'Jeep of Chicago North — Used', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = 'main' WHERE t."slug" = 'jeep-of-chicago'
ON CONFLICT DO NOTHING;
-- END DIAL SEED
