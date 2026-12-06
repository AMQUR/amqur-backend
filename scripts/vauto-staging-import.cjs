const { ConfigService } = require('@nestjs/config');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { InventoryService } = require('../dist/inventory/inventory.service');
const {
  InventoryFeedService,
} = require('../dist/inventory-feed/inventory-feed.service');
const {
  VAutoSftpIngestionService,
} = require('../dist/integrations/vauto/vauto-sftp-ingestion.service');
const { MetricsService } = require('../dist/observability/metrics.service');
const { OpsAlertService } = require('../dist/observability/ops-alert.service');

const mode = process.argv[2];
const stagingProject = 'e4d54510-bbc0-45bc-9d5b-a19a5ad5132c';
const stagingWorker = '9a8e3735-ebca-4093-b2ef-e2a791906477';
if (
  process.env.RAILWAY_PROJECT_ID !== stagingProject ||
  process.env.RAILWAY_ENVIRONMENT_NAME !== 'staging' ||
  process.env.RAILWAY_SERVICE_ID !== stagingWorker ||
  process.env.PROCESS_ROLE !== 'worker' ||
  process.env.AMQUR_VAUTO_PUBLISH_PRICES !== 'false' ||
  process.env.AMQUR_VAUTO_PUBLISH_PHOTOS !== 'false' ||
  !['dry-run', 'import'].includes(mode)
) {
  console.error(
    'vAuto command requires the isolated staging worker and both publication flags off',
  );
  process.exit(2);
}
if (mode === 'import' && process.env.AMQUR_VAUTO_SFTP_ENABLED !== 'true') {
  console.error(
    'Enable the authorized staging SFTP ingestion flag before importing',
  );
  process.exit(2);
}

const config = new ConfigService();
const prisma = new PrismaService();
const metrics = new MetricsService();
const service = new VAutoSftpIngestionService(
  prisma,
  config,
  new InventoryFeedService(),
  new InventoryService(prisma),
  metrics,
  new OpsAlertService(config, metrics),
);

(async () => {
  const results = await service.runAllSources({ dryRun: mode === 'dry-run' });
  const expected = mode === 'dry-run' ? 'DRY_RUN' : 'SUCCEEDED';
  const ok =
    results.length === 10 &&
    results.every((result) => result.status === expected);
  console.log(
    JSON.stringify(
      { mode, ok, verifiedAt: new Date().toISOString(), results },
      null,
      2,
    ),
  );
  if (!ok) process.exitCode = 1;
})()
  .catch(() => {
    console.error('Staging vAuto command failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
