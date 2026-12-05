import { Module } from '@nestjs/common';
import { InventorySyncService } from './inventory-sync.service';
import { IntegrationsModule } from '../integrations/integrations.module';
import { VAutoSftpSchedulerService } from './vauto-sftp-scheduler.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [IntegrationsModule, PrismaModule],
  providers: [InventorySyncService, VAutoSftpSchedulerService],
  exports: [VAutoSftpSchedulerService],
})
export class InventorySyncModule {}
