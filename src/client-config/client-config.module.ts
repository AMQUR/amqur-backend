import { forwardRef, Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { PublicModule } from '../public/public.module';
import { ClientConfigController } from './client-config.controller';
import { ClientConfigService } from './client-config.service';
import { ConfigAuditService } from './config-audit.service';
import { ConfigResolverService } from './config-resolver.service';

/**
 * Database-driven client configuration: resolver (directory, feed map, origins, recipients),
 * admin API under /ops/config and the ConfigAudit history. Global so any module can inject
 * ConfigResolverService.
 */
@Global()
@Module({
  imports: [
    PrismaModule,
    FeatureFlagsModule,
    IntegrationsModule,
    OnboardingModule,
    forwardRef(() => PublicModule),
  ],
  controllers: [ClientConfigController],
  providers: [ClientConfigService, ConfigAuditService, ConfigResolverService],
  exports: [ConfigResolverService, ConfigAuditService, ClientConfigService],
})
export class ClientConfigModule {}
