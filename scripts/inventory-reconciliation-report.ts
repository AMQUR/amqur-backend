/**
 * Read-only inventory reconciliation report for an operator.
 *
 *   npx ts-node scripts/inventory-reconciliation-report.ts            # table
 *   npx ts-node scripts/inventory-reconciliation-report.ts --json     # same aggregate as JSON
 *
 * Reads the database DATABASE_URL points at through the existing Prisma connection and prints
 * the same per-store / per-feed aggregate the Command Center shows. Counts only: no VIN, stock
 * number, price or customer data is printed. It performs no writes — every query runs inside
 * one transaction the database itself holds READ ONLY, so a write would be refused.
 */
import { PrismaClient } from '@prisma/client';
import { VERIFICATION_FIELDS } from '../src/inventory-reconciliation/field-verification';
import {
  aggregateReconciliation,
  type StoreReconciliation,
} from '../src/inventory-reconciliation/reconciliation-report';

const VAUTO_SOURCE = 'vauto_sftp:';

export async function collect(prisma: PrismaClient, now = new Date()) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const [tenants, locations, vehicles, runs] = await Promise.all([
        tx.tenant.findMany({ select: { id: true, slug: true } }),
        tx.location.findMany({ select: { id: true, slug: true } }),
        tx.vehicle.findMany({
          where: { source: { startsWith: VAUTO_SOURCE } },
          select: {
            tenantId: true,
            locationId: true,
            feedSourceKey: true,
            status: true,
            reconciliationStatus: true,
            lifecycleState: true,
            fieldVerification: true,
          },
        }),
        tx.inventoryImportRun.findMany({
          where: {
            feedSourceKey: { not: null },
            startedAt: { gte: new Date(now.getTime() - 7 * 86_400_000) },
          },
          orderBy: { startedAt: 'desc' },
          take: 20_000,
          select: {
            id: true,
            tenantId: true,
            locationId: true,
            feedSourceKey: true,
            status: true,
            startedAt: true,
            completedAt: true,
            sourceModifiedAt: true,
            anomalyFlags: true,
            errorMessage: true,
            headerColumns: true,
          },
        }),
      ]);
      return {
        tenantSlug: new Map(tenants.map((t) => [t.id, t.slug])),
        locationSlug: new Map(locations.map((l) => [l.id, l.slug])),
        stores: aggregateReconciliation(vehicles, runs, now),
      };
    },
    { timeout: 60_000 },
  );
}

export function render(
  stores: StoreReconciliation[],
  names: { tenantSlug: Map<string, string>; locationSlug: Map<string, string> },
): string {
  const lines: string[] = [];
  for (const s of stores) {
    lines.push(
      '',
      `STORE ${names.tenantSlug.get(s.tenantId) ?? s.tenantId} / ${s.locationId ? (names.locationSlug.get(s.locationId) ?? s.locationId) : '(no location)'}`,
      `  vehicles=${s.vehicles} reconciled_basic=${s.reconciledBasic} pending=${s.pending} not_computed=${s.notComputed} withheld=${s.withheldFromCustomers} missing=${s.missing} removed=${s.removed}`,
    );
    for (const f of s.feeds) {
      lines.push(
        `  FEED ${f.feedSourceKey}`,
        `    vehicles=${f.vehicles} derived: RECONCILED_BASIC=${f.byDerivedStatus.RECONCILED_BASIC} PENDING_RECONCILIATION=${f.byDerivedStatus.PENDING_RECONCILIATION} NOT_COMPUTED=${f.byDerivedStatus.NOT_COMPUTED}`,
        `    row status: ${
          Object.entries(f.byRowStatus)
            .map(([k, n]) => `${k}=${n}`)
            .join(' ') || '-'
        }`,
        `    last successful import: ${f.lastSuccessfulImport ? `${f.lastSuccessfulImport.ageMinutes} min ago (export ${f.lastSuccessfulImport.exportModifiedAt ?? 'time unknown'})` : 'none on record'}`,
        `    last import: ${f.lastImport ? `${f.lastImport.status} at ${f.lastImport.at}${f.lastImport.detail ? ` [${f.lastImport.detail}]` : ''}` : 'none in window'}`,
        `    fields (pass/fail): ${VERIFICATION_FIELDS.map((k) => `${k}=${f.fields[k].pass}/${f.fields[k].fail}`).join(' ')}`,
        `    duplicates: stock_shared=${f.duplicates.stockSharedAcrossVins} vin_in_another_store=${f.duplicates.vinListedByAnotherStore} imports_rejected(dup_vin=${f.duplicates.importsRejectedDuplicateVin} dup_stock=${f.duplicates.importsRejectedDuplicateStock} vin_in_other_feed=${f.duplicates.importsRejectedVinInOtherFeed})`,
        `    withheld=${f.withheldFromCustomers} in_transit=${f.inTransit} missing=${f.missing} removed=${f.removed}`,
        `    export columns: ${
          f.evidenceColumns
            ? Object.entries(f.evidenceColumns)
                .map(([k, present]) => `${k}=${present ? 'yes' : 'no'}`)
                .join(' ')
            : 'not recorded yet'
        }`,
      );
      for (const r of f.topFailureReasons)
        lines.push(`    reason ${r.field}.${r.reason}: ${r.count}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const now = new Date();
    const { stores, tenantSlug, locationSlug } = await collect(prisma, now);
    if (process.argv.includes('--json')) {
      console.log(
        JSON.stringify({ generatedAt: now.toISOString(), stores }, null, 2),
      );
      return;
    }
    console.log(`Inventory reconciliation report — ${now.toISOString()}`);
    console.log(
      'Read-only. Counts only. Import window: last 7 days. Scope: vAuto SFTP units.',
    );
    console.log(
      render(stores, { tenantSlug, locationSlug }) || '\n(no vAuto units)',
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      `inventory-reconciliation-report failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    process.exit(1);
  });
}
