import { Module } from '@nestjs/common';
import { LeadsService } from './leads.service';
import { LeadDedupeService } from './lead-dedupe.service';
import { LeadsController } from './leads.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';

@Module({
  imports: [PrismaModule, FeatureFlagsModule],
  controllers: [LeadsController],
  providers: [LeadsService, LeadDedupeService],
  exports: [LeadsService, LeadDedupeService],
})
export class LeadsModule {}
