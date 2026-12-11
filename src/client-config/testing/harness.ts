import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { PublicService } from '../../public/public.service';
import { OnboardingService } from '../../onboarding/onboarding.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { SecretVaultService } from '../../integrations/core/secret-vault.service';
import { LeadDeliveryRouteService } from '../../integrations/adf/lead-delivery-route.service';
import { ClientConfigService } from '../client-config.service';
import { ConfigAuditService } from '../config-audit.service';
import { ConfigResolverService } from '../config-resolver.service';
import { buildDialSeed } from '../dial-defaults';
import type { ConfigActor } from '../client-config.types';
import { FakePrisma } from './fake-prisma';

export const SUPER: ConfigActor = { sub: 'u_super', role: 'SUPER_ADMIN' };

/** Real services wired over the in-memory Prisma fake. No network, no database. */
export function buildHarness() {
  const fake = new FakePrisma();
  const prisma = fake as unknown as PrismaService;
  const config = {
    get: (k: string) =>
      k === 'INTEGRATION_ENCRYPTION_KEY'
        ? 'unit-test-only-key-0123456789abcdef-not-a-real-secret'
        : undefined,
  } as unknown as ConfigService;
  const publicService = {
    bumpConfigVersion: async (tenantId: string) => {
      await fake.tenant.updateMany({
        where: { id: tenantId },
        data: { configVersion: { increment: 1 } },
      });
    },
    invalidateWidgetConfigCache: async () => undefined,
  } as unknown as PublicService;
  const vault = new SecretVaultService(config);
  const routes = new LeadDeliveryRouteService(prisma, vault, config);
  const onboarding = new OnboardingService(prisma, publicService);
  const flags = new FeatureFlagsService(prisma);
  const audit = new ConfigAuditService(prisma);
  const resolver = new ConfigResolverService(prisma, vault);
  const service = new ClientConfigService(
    prisma,
    audit,
    resolver,
    flags,
    publicService,
    onboarding,
    routes,
    vault,
  );
  return { fake, prisma, service, resolver, audit, routes, vault };
}

/**
 * Create the five live Dial dealerships (tenant + the locations their feeds point at) the way
 * they exist in the database, without any client-config rows.
 */
export async function seedDialTenants(fake: FakePrisma) {
  const seed = buildDialSeed();
  const group = await fake.dealerGroup.create({
    data: { slug: 'dial-auto-group', name: 'Dial Auto Group' },
  });
  for (const p of seed.profiles) {
    const t = await fake.tenant.create({
      data: {
        slug: p.tenantSlug,
        name: p.displayName,
        dealerGroupId: group.id,
      },
    });
    const slugs = new Set<string>(['main']);
    seed.feeds
      .filter((f) => f.tenantSlug === p.tenantSlug)
      .forEach((f) => slugs.add(f.locationSlug));
    for (const slug of slugs)
      await fake.location.create({
        data: { tenantId: t.id, slug, name: p.displayName },
      });
  }
  return { group, seed };
}
