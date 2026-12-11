import { Global, Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { OpsIncidentService } from './ops-incident.service';
import { OpsAlertDestinationService } from './ops-alert-destination.service';
import { OpsAlertsController } from './ops-alerts.controller';

/**
 * Internal alert system: persistent incidents, the staff notification center and optional
 * external destinations. Global so the watchdog and the handoff queue can raise incidents.
 */
@Global()
@Module({
  imports: [IntegrationsModule],
  controllers: [OpsAlertsController],
  providers: [OpsIncidentService, OpsAlertDestinationService],
  exports: [OpsIncidentService, OpsAlertDestinationService],
})
export class OpsAlertsModule {}
