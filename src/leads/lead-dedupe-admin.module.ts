import { Module } from '@nestjs/common';
import { LeadsModule } from './leads.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { LeadDedupeAdminController } from './lead-dedupe-admin.controller';

/** Separate from LeadsModule because IntegrationsModule already imports LeadsModule. */
@Module({
  imports: [LeadsModule, IntegrationsModule],
  controllers: [LeadDedupeAdminController],
})
export class LeadDedupeAdminModule {}
