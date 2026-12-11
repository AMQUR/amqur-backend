import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module';
import { InventoryReconciliationController } from './inventory-reconciliation.controller';
import { InventoryReconciliationService } from './inventory-reconciliation.service';

/** Field-level inventory verification, the reconciliation report and the admin recompute. */
@Module({
  imports: [InventoryModule],
  controllers: [InventoryReconciliationController],
  providers: [InventoryReconciliationService],
  exports: [InventoryReconciliationService],
})
export class InventoryReconciliationModule {}
