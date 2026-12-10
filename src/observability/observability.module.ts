import { Module, Global } from '@nestjs/common';
import { MetricsService } from './metrics.service';
import { MetricsController } from './metrics.controller';
import { RetentionService } from './retention.service';
import { OpsAlertService } from './ops-alert.service';
import { OpsStateStore } from './ops-state.store';

@Global()
@Module({
  providers: [MetricsService, RetentionService, OpsAlertService, OpsStateStore],
  controllers: [MetricsController],
  exports: [MetricsService, RetentionService, OpsAlertService, OpsStateStore],
})
export class ObservabilityModule {}
