import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PublicService } from '../public/public.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import {
  FeatureFlagsService,
  PLATFORM_FEATURE_DEFAULTS,
  RESERVED_FLAGS,
} from '../feature-flags/feature-flags.service';
import { isProductionTier } from '../config/deployment-tier';
import { SecretVaultService } from '../integrations/core/secret-vault.service';
import { LeadDeliveryRouteService } from '../integrations/adf/lead-delivery-route.service';
import {
  maskDestination,
  normalizeDestination,
} from '../integrations/adf/destination';
import { parseWeekly } from '../locations/store-hours.service';
import { DIAL_DIFFERENCE_FEED_SOURCES } from '../integrations/vauto/dial-difference-feed-map';
import { staticDealerDirectoryFor } from '../dealer-directory/dealer-directory';
import { ConfigAuditService } from './config-audit.service';
import { ConfigResolverService } from './config-resolver.service';
import { buildDialSeed } from './dial-defaults';
import {
  checkFlagPrerequisites,
  FLAG_PREREQUISITES,
  isKnownFlag,
} from './flag-prerequisites';
import type { FlagFacts } from './flag-prerequisites';
import { normalizeOrigin, parseAllowedOrigins } from './origins';
import { diffForAudit } from './redaction';
import { DEALER_LINK_KEYS, DEPARTMENTS } from './client-config.types';
import type { ConfigActor, Department } from './client-config.types';
import type {
  AiAgentDto,
  BrandingDto,
  ClientMemberDto,
  CreateClientDto,
  CreateFeedAssignmentDto,
  CreateHandoffRecipientDto,
  CreateOriginDto,
  DealershipProfileDto,
  DepartmentDto,
  FeatureFlagsDto,
  IntegrationSettingsDto,
  LeadRouteDto,
  OnboardClientDealershipDto,
  UpdateClientDto,
  UpdateFeedAssignmentDto,
  UpdateHandoffRecipientDto,
  UpdateOriginDto,
  UpdateUserPermissionDto,
  VerifyHandoffRecipientDto,
} from './client-config.dto';

const json = (v: unknown) => v as Prisma.InputJsonValue;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

const SECRETISH =
  /secret|password|passwd|token|api[-_]?key|authorization|credential|private[-_]?key|bearer/i;

const HANDOFF_SELECT = {
  id: true,
  tenantId: true,
  locationId: true,
  department: true,
  channel: true,
  label: true,
  destinationMasked: true,
  enabled: true,
  verified: true,
  verifiedAt: true,
  verifiedById: true,
  createdAt: true,
  updatedAt: true,
} as const;

const USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  isActive: true,
  mfaEnabled: true,
  locationId: true,
  createdAt: true,
} as const;

const AI_FLAGS = [
  'llmDisabled',
  'verboseReplies',
  'contextualRapport',
  'multilingual',
] as const;
const AI_COPY = [
  'assistantDisplayName',
  'welcomeMessage',
  'escalationMessage',
  'supportedLocales',
] as const;
const BRANDING_FIELDS = [
  'assistantDisplayName',
  'welcomeMessage',
  'primaryColor',
  'accentColor',
  'logoUrl',
  'logoAlt',
  'launcherIconUrl',
  'phone',
  'websiteUrl',
  'privacyUrl',
  'termsUrl',
  'escalationMessage',
  'disclaimerText',
  'theme',
] as const;
const BRANDING_URLS = [
  'logoUrl',
  'launcherIconUrl',
  'websiteUrl',
  'privacyUrl',
  'termsUrl',
] as const;

const isHttps = (v: unknown): boolean => {
  if (typeof v !== 'string') return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * Staff administration of client configuration. Every method takes the tenant it acts on as an
 * explicit argument (resolved by the controller from the JWT), every query carries that
 * tenantId, and every write records a ConfigAudit row.
 */
@Injectable()
export class ClientConfigService {
  private readonly logger = new Logger(ClientConfigService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: ConfigAuditService,
    private readonly resolver: ConfigResolverService,
    private readonly flags: FeatureFlagsService,
    private readonly publicService: PublicService,
    private readonly onboarding: OnboardingService,
    private readonly routes: LeadDeliveryRouteService,
    private readonly vault: SecretVaultService,
  ) {}

  // ───────────────────────────── helpers

  private async tenant(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        slug: true,
        name: true,
        dealerGroupId: true,
        allowedOrigins: true,
        featureFlags: true,
        publicConfig: true,
        configVersion: true,
      },
    });
    if (!t) throw new NotFoundException('Dealership not found');
    return t;
  }

  private async location(tenantId: string, locationId: string) {
    const l = await this.prisma.location.findFirst({
      where: { id: locationId, tenantId },
      select: {
        id: true,
        slug: true,
        name: true,
        featureFlags: true,
        departmentHours: true,
        storeHoursVerifiedAt: true,
        escalationRecipients: true,
        inventoryFeedUrl: true,
      },
    });
    if (!l)
      throw new NotFoundException('Location not found for this dealership');
    return l;
  }

  private async bump(tenantId: string) {
    await this.publicService.bumpConfigVersion(tenantId).catch(() => undefined);
  }

  // ───────────────────────────── clients (DealerGroup)

  async listClients(scope: { all: boolean; tenantId: string }) {
    let where: Prisma.DealerGroupWhereInput = {};
    if (!scope.all) {
      const t = await this.tenant(scope.tenantId);
      if (!t.dealerGroupId) return [];
      where = { id: t.dealerGroupId };
    }
    const groups = await this.prisma.dealerGroup.findMany({
      where,
      orderBy: { name: 'asc' },
      select: {
        id: true,
        slug: true,
        name: true,
        groupSiteTenantId: true,
        createdAt: true,
        updatedAt: true,
        // A tenant admin sees their own client, not its other dealerships.
        tenants: {
          where: scope.all ? {} : { id: scope.tenantId },
          select: { id: true, slug: true, name: true },
          orderBy: { name: 'asc' },
        },
      },
    });
    const profiles = await this.prisma.clientProfile.findMany({
      where: { dealerGroupId: { in: groups.map((g) => g.id) } },
    });
    return groups.map((g) => {
      const p = profiles.find((x) => x.dealerGroupId === g.id);
      return {
        ...g,
        status: p?.status ?? 'ACTIVE',
        notes: scope.all ? (p?.notes ?? null) : null,
      };
    });
  }

  async createClient(dto: CreateClientDto, actor: ConfigActor) {
    const exists = await this.prisma.dealerGroup.findUnique({
      where: { slug: dto.slug },
      select: { id: true },
    });
    if (exists) throw new ConflictException('A client with this slug exists');
    const group = await this.prisma.$transaction(async (tx) => {
      const g = await tx.dealerGroup.create({
        data: { slug: dto.slug, name: dto.name },
        select: { id: true, slug: true, name: true },
      });
      await tx.clientProfile.create({
        data: {
          dealerGroupId: g.id,
          status: dto.status ?? 'ONBOARDING',
          notes: dto.notes ?? null,
          createdById: actor.sub,
        },
      });
      await this.audit.record(
        {
          dealerGroupId: g.id,
          actor,
          entity: 'Client',
          entityId: g.id,
          action: 'CREATE',
          changes: diffForAudit(null, {
            slug: g.slug,
            name: g.name,
            status: dto.status ?? 'ONBOARDING',
          }),
        },
        tx,
      );
      return g;
    });
    return { ...group, status: dto.status ?? 'ONBOARDING' };
  }

  async updateClient(id: string, dto: UpdateClientDto, actor: ConfigActor) {
    const g = await this.prisma.dealerGroup.findUnique({
      where: { id },
      select: { id: true, name: true, groupSiteTenantId: true },
    });
    if (!g) throw new NotFoundException('Client not found');
    const profile = await this.prisma.clientProfile.findUnique({
      where: { dealerGroupId: id },
    });
    if (dto.groupSiteTenantId) {
      const t = await this.prisma.tenant.findFirst({
        where: { id: dto.groupSiteTenantId, dealerGroupId: id },
        select: { id: true },
      });
      if (!t)
        throw new BadRequestException(
          'The group site must be a dealership of this client',
        );
    }
    const before = {
      name: g.name,
      groupSiteTenantId: g.groupSiteTenantId,
      status: profile?.status ?? 'ACTIVE',
      notes: profile?.notes ?? null,
    };
    const after = {
      name: dto.name ?? before.name,
      groupSiteTenantId:
        dto.groupSiteTenantId !== undefined
          ? dto.groupSiteTenantId
          : before.groupSiteTenantId,
      status: dto.status ?? before.status,
      notes: dto.notes !== undefined ? dto.notes : before.notes,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.dealerGroup.update({
        where: { id },
        data: { name: after.name, groupSiteTenantId: after.groupSiteTenantId },
      });
      await tx.clientProfile.upsert({
        where: { dealerGroupId: id },
        create: {
          dealerGroupId: id,
          status: after.status,
          notes: after.notes,
          createdById: actor.sub,
        },
        update: { status: after.status, notes: after.notes },
      });
      await this.audit.record(
        {
          dealerGroupId: id,
          actor,
          entity: 'Client',
          entityId: id,
          action: 'UPDATE',
          changes: diffForAudit(before, after),
        },
        tx,
      );
    });
    await this.resolver.invalidate();
    return { id, ...after };
  }

  async listClientMembers(dealerGroupId: string) {
    const rows = await this.prisma.dealerGroupMembership.findMany({
      where: { dealerGroupId },
      orderBy: { createdAt: 'asc' },
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: rows.map((r) => r.userId) } },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        tenantId: true,
      },
    });
    return rows.map((r) => ({
      userId: r.userId,
      role: r.role,
      createdAt: r.createdAt,
      user: users.find((u) => u.id === r.userId) ?? null,
    }));
  }

  /** Client-scoped permission: a user must belong to one of the client's dealerships. */
  async setClientMember(
    dealerGroupId: string,
    dto: ClientMemberDto,
    actor: ConfigActor,
  ) {
    const user = await this.prisma.user.findFirst({
      where: { id: dto.userId, tenant: { dealerGroupId } },
      select: { id: true },
    });
    if (!user)
      throw new BadRequestException(
        'User does not belong to a dealership of this client',
      );
    const existing = await this.prisma.dealerGroupMembership.findUnique({
      where: { dealerGroupId_userId: { dealerGroupId, userId: dto.userId } },
    });
    const row = await this.prisma.dealerGroupMembership.upsert({
      where: { dealerGroupId_userId: { dealerGroupId, userId: dto.userId } },
      create: { dealerGroupId, userId: dto.userId, role: dto.role },
      update: { role: dto.role },
    });
    await this.audit.record({
      dealerGroupId,
      actor,
      entity: 'ClientMembership',
      entityId: dto.userId,
      action: existing ? 'UPDATE' : 'CREATE',
      changes: diffForAudit(existing ? { role: existing.role } : null, {
        role: row.role,
      }),
    });
    return { userId: row.userId, role: row.role };
  }

  async removeClientMember(
    dealerGroupId: string,
    userId: string,
    actor: ConfigActor,
  ) {
    const res = await this.prisma.dealerGroupMembership.deleteMany({
      where: { dealerGroupId, userId },
    });
    if (!res.count) throw new NotFoundException('Membership not found');
    await this.audit.record({
      dealerGroupId,
      actor,
      entity: 'ClientMembership',
      entityId: userId,
      action: 'DELETE',
      changes: [{ field: 'role', before: 'member', after: null }],
    });
    return { ok: true };
  }

  // ───────────────────────────── dealerships

  async listDealerships(scope: {
    all: boolean;
    tenantId: string;
    clientId?: string;
  }) {
    const tenants = await this.prisma.tenant.findMany({
      where: scope.all
        ? scope.clientId
          ? { dealerGroupId: scope.clientId }
          : {}
        : { id: scope.tenantId },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        slug: true,
        name: true,
        dealerGroupId: true,
        configVersion: true,
        locations: { select: { id: true, slug: true, name: true } },
      },
    });
    const profiles = await this.prisma.dealershipProfile.findMany({
      where: { tenantId: { in: tenants.map((t) => t.id) } },
    });
    return tenants.map((t) => {
      const p = profiles.find((x) => x.tenantId === t.id) ?? null;
      return {
        ...t,
        profile: p,
        directorySource: p?.verified
          ? ('database' as const)
          : staticDealerDirectoryFor(t.slug)?.self
            ? ('built_in_fallback' as const)
            : ('none' as const),
      };
    });
  }

  async getDealership(tenantId: string) {
    const [row] = await this.listDealerships({ all: false, tenantId });
    if (!row) throw new NotFoundException('Dealership not found');
    return row;
  }

  private validateLinks(links: Record<string, string> | undefined) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(links ?? {})) {
      if (!(DEALER_LINK_KEYS as readonly string[]).includes(k))
        throw new BadRequestException(`Unknown link '${k}'`);
      if (v === '' || v === null || v === undefined) continue;
      if (!isHttps(v) || String(v).length > 500)
        throw new BadRequestException(`Link '${k}' must be an https URL`);
      out[k] = v;
    }
    return out;
  }

  async upsertDealershipProfile(
    tenantId: string,
    dto: DealershipProfileDto,
    actor: ConfigActor,
    opts: { skipInvalidate?: boolean } = {},
  ) {
    await this.tenant(tenantId);
    if (dto.locationId) await this.location(tenantId, dto.locationId);
    const links = this.validateLinks(dto.links);
    const existing = await this.prisma.dealershipProfile.findUnique({
      where: { tenantId },
    });
    const data = {
      locationId: dto.locationId ?? existing?.locationId ?? null,
      rooftopId: dto.rooftopId,
      sourceRecordId: dto.sourceRecordId ?? dto.rooftopId,
      displayName: dto.displayName.trim(),
      sideOfTown: dto.sideOfTown?.trim() ?? existing?.sideOfTown ?? '',
      brands: dto.brands ?? existing?.brands ?? [],
      address: dto.address?.trim() ?? existing?.address ?? '',
      websitePlatform:
        dto.websitePlatform?.trim() ?? existing?.websitePlatform ?? '',
      links: dto.links ? links : obj(existing?.links),
      aliases: dto.aliases ?? existing?.aliases ?? [],
      sortOrder: dto.sortOrder ?? existing?.sortOrder ?? 0,
      source: dto.source.trim(),
      asOf: dto.asOf,
      // Facts are customer-visible only after someone says they checked them.
      verified: dto.verify === true,
      verifiedAt: dto.verify === true ? new Date() : null,
      verifiedById: dto.verify === true ? actor.sub : null,
    };
    const fields = Object.keys(data).filter(
      (k) => k !== 'verifiedAt' && k !== 'verifiedById',
    );
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dealershipProfile.upsert({
        where: { tenantId },
        create: { tenantId, ...data, links: json(data.links) },
        update: { ...data, links: json(data.links) },
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'DealershipProfile',
          entityId: row.id,
          action: existing ? 'UPDATE' : 'CREATE',
          changes: diffForAudit(
            existing as unknown as Record<string, unknown> | null,
            data,
            fields,
          ),
        },
        tx,
      );
      return row;
    });
    if (!opts.skipInvalidate) await this.resolver.invalidate();
    return saved;
  }

  async assignClient(
    tenantId: string,
    dealerGroupId: string | null,
    actor: ConfigActor,
  ) {
    const t = await this.tenant(tenantId);
    if (dealerGroupId) {
      const g = await this.prisma.dealerGroup.findUnique({
        where: { id: dealerGroupId },
        select: { id: true },
      });
      if (!g) throw new NotFoundException('Client not found');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.tenant.update({
        where: { id: tenantId },
        data: { dealerGroupId },
      });
      await this.audit.record(
        {
          tenantId,
          dealerGroupId: dealerGroupId ?? t.dealerGroupId,
          actor,
          entity: 'Dealership',
          entityId: tenantId,
          action: 'UPDATE',
          changes: diffForAudit(
            { dealerGroupId: t.dealerGroupId },
            { dealerGroupId },
          ),
        },
        tx,
      );
    });
    await this.resolver.invalidate();
    return { tenantId, dealerGroupId };
  }

  // ───────────────────────────── onboarding (wraps OnboardingService)

  async onboard(dto: OnboardClientDealershipDto, actor: ConfigActor) {
    const d = dto.dealership;
    const origins = (d.allowedOrigins ?? []).map((o) => {
      const n = normalizeOrigin(o);
      if (!n)
        throw new BadRequestException(
          `'${String(o).slice(0, 80)}' is not a valid origin (https://host, no path)`,
        );
      return n;
    });
    if (dto.profile) this.validateLinks(dto.profile.links);
    // A brand-new dealership has none of the prerequisites, so onboarding cannot be a way
    // around the feature-flag guard: gated flags are switched on afterwards, per flag.
    for (const [k, v] of Object.entries(d.featureFlags ?? {})) {
      if (!isKnownFlag(k))
        throw new BadRequestException(`Unknown feature flag '${k}'`);
      if (v === true && (RESERVED_FLAGS[k] || FLAG_PREREQUISITES[k]))
        throw new ConflictException(
          `'${k}' cannot be enabled during onboarding (${RESERVED_FLAGS[k] ?? FLAG_PREREQUISITES[k]}). Enable it afterwards under Feature flags.`,
        );
    }
    const existingTenant = await this.prisma.tenant.findUnique({
      where: { slug: d.tenantSlug },
      select: { id: true },
    });
    for (const f of dto.feeds ?? []) {
      const clash = await this.prisma.inventoryFeedAssignment.findFirst({
        where: {
          provider: 'VAUTO_SFTP',
          OR: [{ sourceKey: f.sourceKey }, { remoteDir: f.remoteDir }],
        },
        select: { tenantId: true, sourceKey: true },
      });
      const builtIn = DIAL_DIFFERENCE_FEED_SOURCES.find(
        (s) => s.feedSourceKey === f.sourceKey || s.remoteDir === f.remoteDir,
      );
      if (
        (clash && clash.tenantId !== existingTenant?.id) ||
        (builtIn && builtIn.tenantSlug !== d.tenantSlug)
      )
        throw new ConflictException(
          `Inventory feed '${f.sourceKey}' already belongs to another dealership`,
        );
    }
    const plan = {
      origins,
      profile: dto.profile
        ? {
            rooftopId: dto.profile.rooftopId,
            verified: dto.profile.verify === true,
          }
        : null,
      departments: (dto.departments ?? []).map((x) => x.department),
      feeds: (dto.feeds ?? []).map((f) => f.sourceKey),
    };
    const base = (await this.onboarding.onboard(
      {
        ...d,
        allowedOrigins: origins.length ? origins : d.allowedOrigins,
        dryRun: dto.dryRun === true,
      },
      actor.sub,
    )) as {
      dealerGroupId: string | null;
      tenant: { id: string; slug: string; name: string };
      location: { id: string; slug: string; name: string };
      adminUserId: string | null;
    };
    if (dto.dryRun === true)
      return { dryRun: true, applied: false, onboarding: base, plan };

    const tenantId = base.tenant.id;
    const locationId = base.location.id;
    await this.syncOriginsFromTenant(tenantId, actor.sub);
    if (base.dealerGroupId) {
      await this.prisma.clientProfile.upsert({
        where: { dealerGroupId: base.dealerGroupId },
        create: {
          dealerGroupId: base.dealerGroupId,
          status: 'ONBOARDING',
          createdById: actor.sub,
        },
        update: {},
      });
    }
    if (dto.profile)
      await this.upsertDealershipProfile(
        tenantId,
        { ...dto.profile, locationId },
        actor,
        { skipInvalidate: true },
      );
    for (const dep of dto.departments ?? [])
      await this.upsertDepartment(
        tenantId,
        {
          locationId,
          department: dep.department,
          phone: dep.phone ?? null,
          enabled: dep.enabled,
          verify: dep.verify,
          source: dto.profile?.source,
          asOf: dto.profile?.asOf,
        },
        actor,
        { skipInvalidate: true },
      );
    for (const f of dto.feeds ?? []) {
      const own = await this.prisma.inventoryFeedAssignment.findFirst({
        where: { provider: 'VAUTO_SFTP', sourceKey: f.sourceKey, tenantId },
        select: { id: true },
      });
      if (!own)
        await this.createFeedAssignment({ ...f, tenantId, locationId }, actor, {
          skipInvalidate: true,
        });
    }
    await this.audit.record({
      tenantId,
      dealerGroupId: base.dealerGroupId,
      actor,
      entity: 'Dealership',
      entityId: tenantId,
      action: 'ONBOARD',
      changes: [
        { field: 'tenantSlug', before: null, after: base.tenant.slug },
        { field: 'locationSlug', before: null, after: base.location.slug },
        { field: 'origins', before: null, after: plan.origins },
        { field: 'feeds', before: null, after: plan.feeds },
        { field: 'departments', before: null, after: plan.departments },
      ],
    });
    await this.resolver.invalidate();
    return { dryRun: false, applied: true, onboarding: base, plan };
  }

  // ───────────────────────────── branding

  async getBranding(tenantId: string) {
    const t = await this.tenant(tenantId);
    const pc = obj(t.publicConfig);
    return {
      tenantId,
      configVersion: t.configVersion,
      branding: Object.fromEntries(
        BRANDING_FIELDS.map((k) => [k, pc[k] ?? null]),
      ),
    };
  }

  async updateBranding(tenantId: string, dto: BrandingDto, actor: ConfigActor) {
    const t = await this.tenant(tenantId);
    const before = obj(t.publicConfig);
    const next = { ...before };
    for (const k of BRANDING_FIELDS) {
      const v = (dto as unknown as Record<string, unknown>)[k];
      if (v === undefined) continue;
      if (
        (BRANDING_URLS as readonly string[]).includes(k) &&
        v !== null &&
        v !== '' &&
        !isHttps(v)
      )
        throw new BadRequestException(`${k} must be an https URL`);
      next[k] = v === '' ? null : v;
    }
    const changes = diffForAudit(before, next, BRANDING_FIELDS);
    if (!changes.length) return this.getBranding(tenantId);
    await this.prisma.$transaction(async (tx) => {
      await tx.tenant.update({
        where: { id: tenantId },
        data: { publicConfig: json(next) },
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'Branding',
          entityId: tenantId,
          action: 'UPDATE',
          changes,
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.bump(tenantId);
    return this.getBranding(tenantId);
  }

  // ───────────────────────────── feature flags (Tenant/Location.featureFlags stay the truth)

  private async flagFacts(
    tenantId: string,
    effective: Record<string, boolean>,
  ): Promise<FlagFacts> {
    const t = await this.tenant(tenantId);
    const [feed, feedUrl, vauto, vehicles, tekion, twilio, route, doc, site] =
      await Promise.all([
        this.prisma.inventoryFeedAssignment.count({
          where: { tenantId, enabled: true },
        }),
        this.prisma.location.count({
          where: { tenantId, inventoryFeedUrl: { not: null } },
        }),
        this.prisma.integrationConnection.count({
          where: {
            tenantId,
            provider: 'VAUTO',
            enabled: true,
            liveReady: true,
          },
        }),
        this.prisma.vehicle.count({ where: { tenantId } }),
        this.prisma.integrationConnection.count({
          where: {
            tenantId,
            provider: 'TEKION',
            enabled: true,
            liveReady: true,
            capability: { not: 'credit_application' },
          },
        }),
        this.prisma.integrationConnection.count({
          where: {
            tenantId,
            provider: 'TWILIO',
            enabled: true,
            liveReady: true,
          },
        }),
        this.prisma.leadDeliveryRoute.count({
          where: { tenantId, enabled: true, verified: true },
        }),
        this.prisma.knowledgeDocument.count({
          where: { tenantId, status: 'PUBLISHED' },
        }),
        this.prisma.dealerGroup.count({
          where: { groupSiteTenantId: tenantId },
        }),
      ]);
    return {
      productionTier: isProductionTier(),
      effective,
      hasInventorySource: feed + feedUrl + vauto + vehicles > 0,
      hasLiveTekion: tekion > 0,
      hasLiveTwilio: twilio > 0,
      hasVerifiedLeadRoute: route > 0,
      hasPublishedKnowledge: doc > 0,
      inDealerGroup: !!t.dealerGroupId,
      isGroupSite: site > 0,
    };
  }

  async getFeatureFlags(tenantId: string, locationId?: string | null) {
    const t = await this.tenant(tenantId);
    const loc = locationId ? await this.location(tenantId, locationId) : null;
    const effective = await this.flags.explain(tenantId, locationId ?? null);
    return {
      tenantId,
      locationId: loc?.id ?? null,
      tenant: obj(t.featureFlags),
      location: loc ? obj(loc.featureFlags) : null,
      effective,
      catalog: Object.keys(PLATFORM_FEATURE_DEFAULTS).map((flag) => ({
        flag,
        default: PLATFORM_FEATURE_DEFAULTS[flag],
        reserved: RESERVED_FLAGS[flag] ?? null,
        prerequisite: FLAG_PREREQUISITES[flag] ?? null,
      })),
    };
  }

  async updateFeatureFlags(
    tenantId: string,
    dto: FeatureFlagsDto,
    actor: ConfigActor,
  ) {
    const t = await this.tenant(tenantId);
    if (dto.scope === 'location' && !dto.locationId)
      throw new BadRequestException(
        'locationId is required for location scope',
      );
    const loc =
      dto.scope === 'location'
        ? await this.location(tenantId, dto.locationId!)
        : null;
    const entries = Object.entries(dto.flags ?? {});
    if (!entries.length) throw new BadRequestException('No flags given');
    for (const [k, v] of entries) {
      if (!isKnownFlag(k))
        throw new BadRequestException(`Unknown feature flag '${k}'`);
      if (v !== null && typeof v !== 'boolean')
        throw new BadRequestException(`'${k}' must be true, false or null`);
    }
    const tenantFlags = obj(t.featureFlags);
    const locFlags = loc ? obj(loc.featureFlags) : {};
    const before = dto.scope === 'tenant' ? tenantFlags : locFlags;
    const next: Record<string, unknown> = { ...before };
    for (const [k, v] of entries) {
      if (v === null) delete next[k];
      else next[k] = v;
    }
    // Effective values once this patch is applied: defaults ← tenant ← location.
    const effective: Record<string, boolean> = { ...PLATFORM_FEATURE_DEFAULTS };
    const layers = dto.scope === 'tenant' ? [next] : [tenantFlags, next];
    for (const layer of layers)
      for (const [k, v] of Object.entries(layer))
        if (typeof v === 'boolean') effective[k] = v;
    const turningOn = entries.filter(
      ([k, v]) => v === true && before[k] !== true,
    );
    if (turningOn.length) {
      const facts = await this.flagFacts(tenantId, effective);
      const refused = turningOn.flatMap(([k]) => {
        const c = checkFlagPrerequisites(k, facts);
        return c.ok ? [] : [{ flag: k, reason: c.reason }];
      });
      if (refused.length)
        throw new ConflictException({
          message: refused.map((r) => r.reason).join(' '),
          code: 'flag_prerequisites_missing',
          refused,
        });
    }
    const changes = diffForAudit(
      before,
      next,
      entries.map(([k]) => k),
    );
    if (!changes.length) return this.getFeatureFlags(tenantId, loc?.id ?? null);
    await this.prisma.$transaction(async (tx) => {
      if (loc)
        await tx.location.updateMany({
          where: { id: loc.id, tenantId },
          data: { featureFlags: json(next) },
        });
      else
        await tx.tenant.update({
          where: { id: tenantId },
          data: { featureFlags: json(next) },
        });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: loc ? 'LocationFeatureFlags' : 'TenantFeatureFlags',
          entityId: loc?.id ?? tenantId,
          action: 'UPDATE',
          changes,
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.bump(tenantId);
    return this.getFeatureFlags(tenantId, loc?.id ?? null);
  }

  // ───────────────────────────── website origins

  /** Re-project the enabled rows into the column the widget token endpoint enforces. */
  private async projectOrigins(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<string | null> {
    const rows = await tx.websiteOrigin.findMany({
      where: { tenantId, enabled: true },
      orderBy: { createdAt: 'asc' },
      select: { origin: true },
    });
    const csv = rows.length ? rows.map((r) => r.origin).join(',') : null;
    await tx.tenant.update({
      where: { id: tenantId },
      data: { allowedOrigins: csv, configVersion: { increment: 1 } },
    });
    return csv;
  }

  /** Adopt origins that reached Tenant.allowedOrigins another way (onboarding, scripts). */
  async syncOriginsFromTenant(tenantId: string, actorId?: string | null) {
    const t = await this.tenant(tenantId);
    const have = await this.prisma.websiteOrigin.findMany({
      where: { tenantId },
      select: { origin: true },
    });
    const missing = parseAllowedOrigins(t.allowedOrigins).filter(
      (o) => !have.some((h) => h.origin === o),
    );
    for (const origin of [...new Set(missing)])
      await this.prisma.websiteOrigin.create({
        data: { tenantId, origin, enabled: true, createdById: actorId ?? null },
      });
    return missing.length;
  }

  async listOrigins(tenantId: string) {
    const t = await this.tenant(tenantId);
    const rows = await this.prisma.websiteOrigin.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
    const enforced = parseAllowedOrigins(t.allowedOrigins);
    return {
      tenantId,
      origins: rows.map((r) => ({
        ...r,
        enforced: enforced.includes(r.origin),
      })),
      /** Enforced today but not managed here yet (adopted on the next write). */
      unmanaged: enforced.filter((o) => !rows.some((r) => r.origin === o)),
    };
  }

  async addOrigin(tenantId: string, dto: CreateOriginDto, actor: ConfigActor) {
    await this.tenant(tenantId);
    const origin = normalizeOrigin(dto.origin);
    if (!origin)
      throw new BadRequestException(
        'Origin must be exactly https://host[:port] — no path, wildcard or list',
      );
    await this.syncOriginsFromTenant(tenantId, actor.sub);
    const dup = await this.prisma.websiteOrigin.findUnique({
      where: { tenantId_origin: { tenantId, origin } },
    });
    if (dup) throw new ConflictException('This origin is already listed');
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.websiteOrigin.create({
        data: {
          tenantId,
          origin,
          enabled: true,
          note: dto.note ?? null,
          createdById: actor.sub,
        },
      });
      await this.projectOrigins(tx, tenantId);
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'WebsiteOrigin',
          entityId: row.id,
          action: 'CREATE',
          changes: diffForAudit(null, { origin, enabled: true }),
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.afterOriginWrite();
    return this.listOrigins(tenantId);
  }

  private async afterOriginWrite() {
    await this.publicService
      .invalidateWidgetConfigCache()
      .catch(() => undefined);
    await this.resolver.invalidate();
  }

  async updateOrigin(
    tenantId: string,
    id: string,
    dto: UpdateOriginDto,
    actor: ConfigActor,
  ) {
    const row = await this.prisma.websiteOrigin.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('Origin not found');
    await this.syncOriginsFromTenant(tenantId, actor.sub);
    const after = {
      enabled: dto.enabled ?? row.enabled,
      note: dto.note !== undefined ? dto.note : row.note,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.websiteOrigin.updateMany({
        where: { id, tenantId },
        data: after,
      });
      await this.projectOrigins(tx, tenantId);
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'WebsiteOrigin',
          entityId: id,
          action:
            dto.enabled === undefined || dto.enabled === row.enabled
              ? 'UPDATE'
              : dto.enabled
                ? 'ENABLE'
                : 'DISABLE',
          changes: diffForAudit(
            { enabled: row.enabled, note: row.note },
            after,
          ),
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.afterOriginWrite();
    return this.listOrigins(tenantId);
  }

  async removeOrigin(
    tenantId: string,
    id: string,
    reason: string,
    actor: ConfigActor,
  ) {
    const row = await this.prisma.websiteOrigin.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('Origin not found');
    await this.syncOriginsFromTenant(tenantId, actor.sub);
    await this.prisma.$transaction(async (tx) => {
      await tx.websiteOrigin.deleteMany({ where: { id, tenantId } });
      await this.projectOrigins(tx, tenantId);
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'WebsiteOrigin',
          entityId: id,
          action: 'DELETE',
          changes: diffForAudit(
            { origin: row.origin, enabled: row.enabled },
            null,
          ),
          reason,
        },
        tx,
      );
    });
    await this.afterOriginWrite();
    return this.listOrigins(tenantId);
  }

  // ───────────────────────────── inventory sources / feed assignments

  async listFeedAssignments(scope: { all: boolean; tenantId: string }) {
    const rows = await this.prisma.inventoryFeedAssignment.findMany({
      where: scope.all ? {} : { tenantId: scope.tenantId },
      orderBy: [{ tenantId: 'asc' }, { sourceKey: 'asc' }],
    });
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
      select: { id: true, slug: true, name: true },
    });
    const envScope = (process.env.AMQUR_VAUTO_SFTP_SOURCE_KEYS ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    const mine = scope.all
      ? null
      : await this.tenant(scope.tenantId).then((t) => t.slug);
    return {
      assignments: rows.map((r) => ({
        ...r,
        tenant: tenants.find((t) => t.id === r.tenantId) ?? null,
        /** Env still decides which feeds the worker runs; the database decides mapping. */
        inEnvScope: envScope.length ? envScope.includes(r.sourceKey) : null,
      })),
      /** Built-in sources still served from the fallback because no row exists. */
      builtInFallback: DIAL_DIFFERENCE_FEED_SOURCES.filter(
        (s) =>
          !rows.some((r) => r.sourceKey === s.feedSourceKey) &&
          (scope.all || s.tenantSlug === mine),
      ).map((s) => ({
        sourceKey: s.feedSourceKey,
        tenantSlug: s.tenantSlug,
        condition: s.condition,
        displayName: s.displayName,
      })),
    };
  }

  async createFeedAssignment(
    dto: CreateFeedAssignmentDto,
    actor: ConfigActor,
    opts: { skipInvalidate?: boolean } = {},
  ) {
    const t = await this.tenant(dto.tenantId);
    await this.location(dto.tenantId, dto.locationId);
    const provider = dto.provider ?? 'VAUTO_SFTP';
    if (
      dto.remoteDir !== `/${dto.sourceKey}` ||
      !dto.sourceKey.endsWith(`/${dto.condition}`)
    )
      throw new BadRequestException(
        'remoteDir must be "/" + sourceKey, and sourceKey must end with the condition',
      );
    const builtIn = DIAL_DIFFERENCE_FEED_SOURCES.find(
      (s) => s.feedSourceKey === dto.sourceKey || s.remoteDir === dto.remoteDir,
    );
    // A built-in directory can only ever be assigned to the dealership it belongs to: this is
    // what keeps Jeep of Chicago (North) and Dial CDJR (South) from being crossed.
    if (builtIn && builtIn.tenantSlug !== t.slug)
      throw new ConflictException(
        `Feed '${dto.sourceKey}' belongs to ${builtIn.tenantSlug} and cannot be assigned to another dealership`,
      );
    const clash = await this.prisma.inventoryFeedAssignment.findFirst({
      where: {
        provider,
        OR: [{ sourceKey: dto.sourceKey }, { remoteDir: dto.remoteDir }],
      },
      select: { id: true },
    });
    if (clash)
      throw new ConflictException('This feed source is already assigned');
    const data = {
      tenantId: dto.tenantId,
      locationId: dto.locationId,
      provider,
      sourceKey: dto.sourceKey,
      dealerId: dto.dealerId,
      remoteDir: dto.remoteDir,
      condition: dto.condition,
      displayName: dto.displayName.trim(),
      enabled: dto.enabled !== false,
    };
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.inventoryFeedAssignment.create({ data });
      await this.audit.record(
        {
          tenantId: dto.tenantId,
          actor,
          entity: 'InventoryFeedAssignment',
          entityId: r.id,
          action: 'CREATE',
          changes: diffForAudit(null, data),
        },
        tx,
      );
      return r;
    });
    if (!opts.skipInvalidate) await this.resolver.invalidate();
    return row;
  }

  async updateFeedAssignment(
    id: string,
    dto: UpdateFeedAssignmentDto,
    actor: ConfigActor,
  ) {
    const row = await this.prisma.inventoryFeedAssignment.findUnique({
      where: { id },
    });
    if (!row) throw new NotFoundException('Feed assignment not found');
    const after = {
      displayName: dto.displayName?.trim() ?? row.displayName,
      dealerId: dto.dealerId ?? row.dealerId,
      enabled: dto.enabled ?? row.enabled,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.inventoryFeedAssignment.update({ where: { id }, data: after });
      await this.audit.record(
        {
          tenantId: row.tenantId,
          actor,
          entity: 'InventoryFeedAssignment',
          entityId: id,
          action:
            dto.enabled === undefined || dto.enabled === row.enabled
              ? 'UPDATE'
              : dto.enabled
                ? 'ENABLE'
                : 'DISABLE',
          changes: diffForAudit(
            {
              displayName: row.displayName,
              dealerId: row.dealerId,
              enabled: row.enabled,
            },
            after,
          ),
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.resolver.invalidate();
    return { ...row, ...after };
  }

  async deleteFeedAssignment(id: string, reason: string, actor: ConfigActor) {
    const row = await this.prisma.inventoryFeedAssignment.findUnique({
      where: { id },
    });
    if (!row) throw new NotFoundException('Feed assignment not found');
    if (
      DIAL_DIFFERENCE_FEED_SOURCES.some(
        (s) => s.feedSourceKey === row.sourceKey,
      )
    )
      throw new ConflictException(
        'A built-in feed cannot be deleted (the fallback would re-activate it). Disable it instead.',
      );
    await this.prisma.$transaction(async (tx) => {
      await tx.inventoryFeedAssignment.delete({ where: { id } });
      await this.audit.record(
        {
          tenantId: row.tenantId,
          actor,
          entity: 'InventoryFeedAssignment',
          entityId: id,
          action: 'DELETE',
          changes: diffForAudit(
            { sourceKey: row.sourceKey, enabled: row.enabled },
            null,
          ),
          reason,
        },
        tx,
      );
    });
    await this.resolver.invalidate();
    return { ok: true };
  }

  // ───────────────────────────── lead routing (LeadDeliveryRoute stays the truth)

  listLeadRoutes(tenantId: string, locationId?: string | null) {
    return this.routes.listMasked(tenantId, locationId);
  }

  /**
   * Create or rotate a lead destination. It always lands unverified and not production-enabled;
   * verification and production enablement stay operator-only (no HTTP endpoint), as before.
   */
  async configureLeadRoute(
    tenantId: string,
    dto: LeadRouteDto,
    actor: ConfigActor,
  ) {
    const before = (
      await this.routes.listMasked(tenantId, dto.locationId)
    ).find((r) => r.department === dto.department);
    const route = await this.routes.configure(
      tenantId,
      {
        locationId: dto.locationId,
        department: dto.department,
        address: dto.address,
        environment: dto.environment,
        format: dto.format,
        enabled: before?.enabled ?? false,
      },
      actor.sub,
    );
    const pick = (r: typeof route | undefined) =>
      r
        ? {
            destinationMasked: r.destinationMasked,
            environment: r.environment,
            format: r.format,
            enabled: r.enabled,
            verified: r.verified,
            productionEnabled: r.productionEnabled,
          }
        : null;
    await this.audit.record({
      tenantId,
      actor,
      entity: 'LeadDeliveryRoute',
      entityId: route.id,
      action: before ? 'UPDATE' : 'CREATE',
      changes: diffForAudit(pick(before), pick(route)),
      reason: dto.reason,
    });
    return route;
  }

  async setLeadRouteEnabled(
    tenantId: string,
    routeId: string,
    enabled: boolean,
    reason: string,
    actor: ConfigActor,
  ) {
    const before = (await this.routes.listMasked(tenantId)).find(
      (r) => r.id === routeId,
    );
    if (!before) throw new NotFoundException('Route not found');
    const route = await this.routes.setEnabled(
      tenantId,
      routeId,
      enabled,
      actor.sub,
    );
    await this.audit.record({
      tenantId,
      actor,
      entity: 'LeadDeliveryRoute',
      entityId: routeId,
      action: enabled ? 'ENABLE' : 'DISABLE',
      changes: diffForAudit({ enabled: before.enabled }, { enabled }),
      reason,
    });
    return route;
  }

  // ───────────────────────────── department routing

  async listDepartments(tenantId: string, locationId: string) {
    const loc = await this.location(tenantId, locationId);
    const rows = await this.prisma.departmentConfig.findMany({
      where: { tenantId, locationId },
    });
    const hours = obj(loc.departmentHours);
    return {
      tenantId,
      locationId,
      hoursVerified: !!loc.storeHoursVerifiedAt,
      departments: DEPARTMENTS.map((department) => {
        const r = rows.find((x) => x.department === department);
        return {
          department,
          configured: !!r,
          phone: r?.phone ?? null,
          enabled: r?.enabled ?? false,
          verified: r?.verified ?? false,
          source: r?.source ?? null,
          asOf: r?.asOf ?? null,
          sourceRecordId: r?.sourceRecordId ?? null,
          rooftopId: r?.rooftopId ?? null,
          /** From Location.departmentHours; null = same as store hours. */
          hours: hours[department.toLowerCase()] ?? null,
        };
      }),
    };
  }

  async upsertDepartment(
    tenantId: string,
    dto: DepartmentDto,
    actor: ConfigActor,
    opts: { skipInvalidate?: boolean } = {},
  ) {
    const loc = await this.location(tenantId, dto.locationId);
    if (
      dto.hours !== undefined &&
      dto.hours !== null &&
      !parseWeekly(dto.hours)
    )
      throw new BadRequestException(
        'hours must be { mon: { open: "09:00", close: "19:00" }, … }',
      );
    const where = {
      tenantId_locationId_department: {
        tenantId,
        locationId: dto.locationId,
        department: dto.department,
      },
    };
    const existing = await this.prisma.departmentConfig.findUnique({ where });
    const profile = await this.prisma.dealershipProfile.findUnique({
      where: { tenantId },
      select: { rooftopId: true, sourceRecordId: true },
    });
    const phone =
      dto.phone !== undefined ? dto.phone : (existing?.phone ?? null);
    const phoneChanged = phone !== (existing?.phone ?? null);
    if (dto.verify === true && !phone)
      throw new BadRequestException('A phone number is required to verify it');
    if (dto.verify === true && !(dto.source ?? existing?.source))
      throw new BadRequestException('A source is required to verify a phone');
    const data = {
      phone,
      enabled: dto.enabled ?? existing?.enabled ?? true,
      source: dto.source ?? existing?.source ?? null,
      asOf: dto.asOf ?? existing?.asOf ?? null,
      rooftopId: existing?.rooftopId ?? profile?.rooftopId ?? null,
      sourceRecordId:
        existing?.sourceRecordId ?? profile?.sourceRecordId ?? null,
      // A changed number is unverified until someone says they checked it.
      verified:
        dto.verify === true
          ? true
          : phoneChanged
            ? false
            : (existing?.verified ?? false),
    };
    const hoursBefore = obj(loc.departmentHours);
    const key = dto.department.toLowerCase();
    const hoursAfter =
      dto.hours === undefined
        ? hoursBefore
        : { ...hoursBefore, [key]: dto.hours };
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.departmentConfig.upsert({
        where,
        create: {
          tenantId,
          locationId: dto.locationId,
          department: dto.department,
          ...data,
        },
        update: data,
      });
      if (dto.hours !== undefined)
        await tx.location.updateMany({
          where: { id: dto.locationId, tenantId },
          // Hours changed → they must be re-verified before customers see them.
          data: {
            departmentHours: json(hoursAfter),
            storeHoursVerifiedAt: null,
          },
        });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'DepartmentConfig',
          entityId: r.id,
          action: existing ? 'UPDATE' : 'CREATE',
          changes: [
            ...diffForAudit(
              existing as unknown as Record<string, unknown> | null,
              data,
              Object.keys(data),
            ),
            ...(dto.hours !== undefined
              ? diffForAudit(
                  { hours: hoursBefore[key] ?? null },
                  { hours: dto.hours },
                )
              : []),
          ],
        },
        tx,
      );
      return r;
    });
    if (!opts.skipInvalidate) await this.resolver.invalidate();
    return row;
  }

  // ───────────────────────────── handoff / escalation recipients

  listHandoffRecipients(tenantId: string, locationId?: string | null) {
    return this.prisma.handoffRecipient.findMany({
      where: { tenantId, ...(locationId ? { locationId } : {}) },
      orderBy: [
        { locationId: 'asc' },
        { department: 'asc' },
        { createdAt: 'asc' },
      ],
      select: HANDOFF_SELECT,
    });
  }

  private encryptAddress(raw: string) {
    const address = normalizeDestination(raw);
    if (!address)
      throw new BadRequestException(
        'Recipient must be exactly one plain mailbox address',
      );
    // Throws a clear 400 when the encryption key is not configured.
    const fingerprint = this.routes.fingerprint(address);
    const enc = this.vault.encrypt(address);
    return {
      address,
      fields: {
        destinationCiphertext: enc.ciphertext,
        destinationIv: enc.iv,
        destinationAuthTag: enc.authTag,
        destinationFingerprint: fingerprint,
        destinationMasked: maskDestination(address),
      },
    };
  }

  /** Always lands unverified: an unverified recipient is never used for sending. */
  async addHandoffRecipient(
    tenantId: string,
    dto: CreateHandoffRecipientDto,
    actor: ConfigActor,
  ) {
    await this.location(tenantId, dto.locationId);
    const { fields } = this.encryptAddress(dto.address);
    const dup = await this.prisma.handoffRecipient.findFirst({
      where: {
        tenantId,
        locationId: dto.locationId,
        department: dto.department,
        destinationFingerprint: fields.destinationFingerprint,
      },
      select: { id: true },
    });
    if (dup) throw new ConflictException('This recipient is already listed');
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.handoffRecipient.create({
        data: {
          tenantId,
          locationId: dto.locationId,
          department: dto.department,
          label: dto.label?.trim() || null,
          ...fields,
          enabled: true,
          verified: false,
        },
        select: HANDOFF_SELECT,
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'HandoffRecipient',
          entityId: row.id,
          action: 'CREATE',
          changes: diffForAudit(null, {
            locationId: row.locationId,
            department: row.department,
            destinationMasked: row.destinationMasked,
            verified: false,
          }),
        },
        tx,
      );
      return row;
    });
  }

  private async ownRecipient(tenantId: string, id: string) {
    const r = await this.prisma.handoffRecipient.findFirst({
      where: { id, tenantId },
    });
    if (!r) throw new NotFoundException('Recipient not found');
    return r;
  }

  async updateHandoffRecipient(
    tenantId: string,
    id: string,
    dto: UpdateHandoffRecipientDto,
    actor: ConfigActor,
  ) {
    const r = await this.ownRecipient(tenantId, id);
    const after = {
      enabled: dto.enabled ?? r.enabled,
      label: dto.label !== undefined ? dto.label.trim() || null : r.label,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.handoffRecipient.updateMany({
        where: { id, tenantId },
        data: after,
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'HandoffRecipient',
          entityId: id,
          action: 'UPDATE',
          changes: diffForAudit({ enabled: r.enabled, label: r.label }, after),
        },
        tx,
      );
    });
    return this.prisma.handoffRecipient.findFirstOrThrow({
      where: { id, tenantId },
      select: HANDOFF_SELECT,
    });
  }

  /** Verification is bound to the address that was reviewed (it must still be the row's). */
  async verifyHandoffRecipient(
    tenantId: string,
    id: string,
    dto: VerifyHandoffRecipientDto,
    actor: ConfigActor,
  ) {
    const r = await this.ownRecipient(tenantId, id);
    const reviewed = normalizeDestination(dto.address);
    if (
      !reviewed ||
      this.routes.fingerprint(reviewed) !== r.destinationFingerprint
    )
      throw new ConflictException(
        'The address you confirmed is not this recipient’s address',
      );
    const res = await this.prisma.handoffRecipient.updateMany({
      where: { id, tenantId, destinationFingerprint: r.destinationFingerprint },
      data: {
        verified: true,
        verifiedAt: new Date(),
        verifiedById: actor.sub,
        verificationEvidence: dto.evidence.trim().slice(0, 500),
      },
    });
    if (res.count !== 1) throw new ConflictException('Recipient changed');
    await this.audit.record({
      tenantId,
      actor,
      entity: 'HandoffRecipient',
      entityId: id,
      action: 'VERIFY',
      changes: diffForAudit({ verified: r.verified }, { verified: true }),
    });
    return this.prisma.handoffRecipient.findFirstOrThrow({
      where: { id, tenantId },
      select: HANDOFF_SELECT,
    });
  }

  async removeHandoffRecipient(
    tenantId: string,
    id: string,
    actor: ConfigActor,
  ) {
    const r = await this.ownRecipient(tenantId, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.handoffRecipient.deleteMany({ where: { id, tenantId } });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'HandoffRecipient',
          entityId: id,
          action: 'DELETE',
          changes: diffForAudit(
            {
              department: r.department,
              destinationMasked: r.destinationMasked,
              verified: r.verified,
            },
            null,
          ),
        },
        tx,
      );
    });
    return { ok: true };
  }

  /**
   * Copy the addresses already stored in Location.escalationRecipients into managed rows.
   * They arrive UNVERIFIED; nothing is invented and the legacy column is left untouched.
   */
  async importLegacyRecipients(
    tenantId: string,
    locationId: string,
    actor: ConfigActor,
  ) {
    const loc = await this.location(tenantId, locationId);
    const candidates = (loc.escalationRecipients ?? '')
      .split(',')
      .map((s) => normalizeDestination(s))
      .filter((s): s is string => !!s);
    let imported = 0;
    for (const address of [...new Set(candidates)]) {
      try {
        await this.addHandoffRecipient(
          tenantId,
          { locationId, department: 'ALL', address },
          actor,
        );
        imported += 1;
      } catch (e) {
        if (!(e instanceof ConflictException)) throw e;
      }
    }
    return { found: candidates.length, imported };
  }

  // ───────────────────────────── user permissions

  listUsers(tenantId: string) {
    return this.prisma.user.findMany({
      where: { tenantId },
      orderBy: [{ role: 'asc' }, { lastName: 'asc' }],
      select: USER_SELECT,
    });
  }

  async updateUserPermission(
    tenantId: string,
    userId: string,
    dto: UpdateUserPermissionDto,
    actor: ConfigActor,
  ) {
    const u = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
      select: { id: true, role: true, locationId: true, isActive: true },
    });
    if (!u) throw new NotFoundException('User not found');
    const superAdmin = actor.role === 'SUPER_ADMIN';
    if (u.role === Role.SUPER_ADMIN)
      throw new ForbiddenException(
        'A platform administrator is not managed here',
      );
    if (
      u.id === actor.sub &&
      (dto.role !== undefined || dto.isActive === false)
    )
      throw new ForbiddenException(
        'You cannot change your own role or deactivate yourself',
      );
    // Same rule as user creation: only the platform owner makes (or unmakes) an administrator.
    if (
      !superAdmin &&
      (u.role === Role.ADMIN ||
        (dto.role !== undefined && dto.role === 'ADMIN'))
    )
      throw new ForbiddenException(
        'Only a platform administrator can manage ADMIN users',
      );
    if (dto.locationId) await this.location(tenantId, dto.locationId);
    const after = {
      role: (dto.role as Role | undefined) ?? u.role,
      locationId: dto.locationId !== undefined ? dto.locationId : u.locationId,
      isActive: dto.isActive ?? u.isActive,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.user.updateMany({
        where: { id: userId, tenantId },
        data: after,
      });
      // Sessions end when the role drops or the account is switched off.
      if (!after.isActive || after.role !== u.role)
        await tx.refreshToken.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'UserPermission',
          entityId: userId,
          action: 'UPDATE',
          changes: diffForAudit(
            { role: u.role, locationId: u.locationId, isActive: u.isActive },
            after,
          ),
          reason: dto.reason,
        },
        tx,
      );
    });
    return this.prisma.user.findFirstOrThrow({
      where: { id: userId, tenantId },
      select: USER_SELECT,
    });
  }

  // ───────────────────────────── AI agent configuration (existing non-secret settings)

  async getAiAgent(tenantId: string) {
    const t = await this.tenant(tenantId);
    const pc = obj(t.publicConfig);
    const ff = obj(t.featureFlags);
    return {
      tenantId,
      assistantDisplayName: (pc.assistantDisplayName as string) ?? null,
      welcomeMessage: (pc.welcomeMessage as string) ?? null,
      escalationMessage: (pc.escalationMessage as string) ?? null,
      supportedLocales: Array.isArray(pc.supportedLocales)
        ? (pc.supportedLocales as string[])
        : null,
      llmDisabled: ff.llmDisabled === true,
      verboseReplies: ff.verboseReplies === true,
      contextualRapport: ff.contextualRapport === true,
      multilingual: ff.multilingual === true,
      /** Model, keys and prompts are platform-managed and are not settable here. */
      platformManaged: ['model', 'provider credentials', 'system prompts'],
    };
  }

  async updateAiAgent(tenantId: string, dto: AiAgentDto, actor: ConfigActor) {
    const t = await this.tenant(tenantId);
    const d = dto as unknown as Record<string, unknown>;
    const pcBefore = obj(t.publicConfig);
    const ffBefore = obj(t.featureFlags);
    const pc = { ...pcBefore };
    const ff = { ...ffBefore };
    for (const k of AI_COPY) if (d[k] !== undefined) pc[k] = d[k];
    for (const k of AI_FLAGS) if (d[k] !== undefined) ff[k] = d[k];
    if (
      Array.isArray(pc.supportedLocales) &&
      !(pc.supportedLocales as string[]).includes('en')
    )
      throw new BadRequestException('English must stay a supported language');
    const changes = [
      ...diffForAudit(pcBefore, pc, AI_COPY),
      ...diffForAudit(ffBefore, ff, AI_FLAGS),
    ];
    if (!changes.length) return this.getAiAgent(tenantId);
    await this.prisma.$transaction(async (tx) => {
      await tx.tenant.update({
        where: { id: tenantId },
        data: { publicConfig: json(pc), featureFlags: json(ff) },
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'AiAgentConfig',
          entityId: tenantId,
          action: 'UPDATE',
          changes,
          reason: dto.reason,
        },
        tx,
      );
    });
    await this.bump(tenantId);
    return this.getAiAgent(tenantId);
  }

  // ───────────────────────────── integration settings (non-secret only)

  listIntegrationSettings(tenantId: string) {
    return this.prisma.integrationConnection.findMany({
      where: { tenantId },
      orderBy: [{ provider: 'asc' }, { capability: 'asc' }],
      select: {
        id: true,
        provider: true,
        capability: true,
        locationId: true,
        enabled: true,
        liveReady: true,
        config: true,
        updatedAt: true,
      },
    });
  }

  private assertNoSecrets(v: unknown, path = 'config', depth = 0): void {
    if (depth > 5)
      throw new BadRequestException('Settings are nested too deeply');
    if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (SECRETISH.test(k))
          throw new BadRequestException(
            `'${path}.${k}' looks like a credential. Secrets are stored in the vault, not in settings.`,
          );
        this.assertNoSecrets(x, `${path}.${k}`, depth + 1);
      }
  }

  async updateIntegrationSettings(
    tenantId: string,
    id: string,
    dto: IntegrationSettingsDto,
    actor: ConfigActor,
  ) {
    const c = await this.prisma.integrationConnection.findFirst({
      where: { id, tenantId },
      select: { id: true, config: true },
    });
    if (!c) throw new NotFoundException('Integration not found');
    if (JSON.stringify(dto.config).length > 8000)
      throw new BadRequestException('Settings are too large');
    this.assertNoSecrets(dto.config);
    await this.prisma.$transaction(async (tx) => {
      await tx.integrationConnection.updateMany({
        where: { id, tenantId },
        data: { config: json(dto.config) },
      });
      await this.audit.record(
        {
          tenantId,
          actor,
          entity: 'IntegrationSettings',
          entityId: id,
          action: 'UPDATE',
          changes: diffForAudit(obj(c.config), dto.config),
          reason: dto.reason,
        },
        tx,
      );
    });
    return this.prisma.integrationConnection.findFirstOrThrow({
      where: { id, tenantId },
      select: {
        id: true,
        provider: true,
        capability: true,
        locationId: true,
        enabled: true,
        liveReady: true,
        config: true,
        updatedAt: true,
      },
    });
  }

  // ───────────────────────────── what the runtime resolves (read-only diagnostic)

  async resolved(tenantId: string) {
    const t = await this.tenant(tenantId);
    const view = await this.resolver.directoryFor(t.slug);
    const feeds = await this.resolver.feedSources();
    return {
      tenantSlug: t.slug,
      directory: view?.self ?? null,
      groupStoreCount: view?.group.length ?? 0,
      feeds: feeds.filter((f) => f.tenantSlug === t.slug),
      allowedOrigins: parseAllowedOrigins(t.allowedOrigins),
    };
  }

  // ───────────────────────────── idempotent seed of the built-in values

  /**
   * Insert the values that used to be hard-coded, for the dealerships that exist in this
   * database and have no row yet. Never overwrites a row; safe to run any number of times.
   */
  async seedDefaults(opts: { dryRun?: boolean }, actor: ConfigActor | null) {
    const seed = buildDialSeed();
    const slugs = [...new Set(seed.profiles.map((p) => p.tenantSlug))];
    const tenants = await this.prisma.tenant.findMany({
      where: { slug: { in: slugs } },
      select: {
        id: true,
        slug: true,
        locations: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, slug: true },
        },
      },
    });
    const created = { profiles: 0, departments: 0, feeds: 0 };
    const skippedTenants = slugs.filter(
      (s) => !tenants.some((t) => t.slug === s),
    );
    for (const t of tenants) {
      const primary =
        t.locations.find((l) => l.slug === 'main') ?? t.locations[0] ?? null;
      const p = seed.profiles.find((x) => x.tenantSlug === t.slug)!;
      const hasProfile = await this.prisma.dealershipProfile.findUnique({
        where: { tenantId: t.id },
        select: { id: true },
      });
      if (!hasProfile) {
        created.profiles += 1;
        if (!opts.dryRun)
          await this.prisma.dealershipProfile.create({
            data: {
              tenantId: t.id,
              locationId: primary?.id ?? null,
              rooftopId: p.rooftopId,
              sourceRecordId: p.sourceRecordId,
              displayName: p.displayName,
              sideOfTown: p.sideOfTown,
              brands: p.brands,
              address: p.address,
              websitePlatform: p.websitePlatform,
              links: json(p.links),
              aliases: p.aliases,
              sortOrder: p.sortOrder,
              source: p.source,
              asOf: p.asOf,
              verified: true,
              verifiedAt: new Date(),
            },
          });
      }
      if (primary)
        for (const d of seed.departments.filter(
          (x) => x.tenantSlug === t.slug,
        )) {
          const where = {
            tenantId_locationId_department: {
              tenantId: t.id,
              locationId: primary.id,
              department: d.department,
            },
          };
          if (await this.prisma.departmentConfig.findUnique({ where }))
            continue;
          created.departments += 1;
          if (!opts.dryRun)
            await this.prisma.departmentConfig.create({
              data: {
                tenantId: t.id,
                locationId: primary.id,
                department: d.department,
                phone: d.phone,
                enabled: true,
                rooftopId: d.rooftopId,
                sourceRecordId: d.sourceRecordId,
                source: d.source,
                asOf: d.asOf,
                verified: true,
              },
            });
        }
      for (const f of seed.feeds.filter((x) => x.tenantSlug === t.slug)) {
        const loc = t.locations.find((l) => l.slug === f.locationSlug);
        if (!loc) continue;
        const has = await this.prisma.inventoryFeedAssignment.findFirst({
          where: {
            provider: f.provider,
            OR: [{ sourceKey: f.sourceKey }, { remoteDir: f.remoteDir }],
          },
          select: { id: true },
        });
        if (has) continue;
        created.feeds += 1;
        if (!opts.dryRun)
          await this.prisma.inventoryFeedAssignment.create({
            data: {
              tenantId: t.id,
              locationId: loc.id,
              provider: f.provider,
              sourceKey: f.sourceKey,
              dealerId: f.dealerId,
              remoteDir: f.remoteDir,
              condition: f.condition,
              displayName: f.displayName,
              enabled: true,
            },
          });
      }
    }
    const total = created.profiles + created.departments + created.feeds;
    if (!opts.dryRun && total > 0) {
      await this.audit.record({
        actor,
        entity: 'ClientConfigSeed',
        action: 'SEED',
        changes: [{ field: 'created', before: null, after: created }],
      });
      await this.resolver.invalidate();
    }
    this.logger.log(
      `Client config seed${opts.dryRun ? ' (dry run)' : ''}: profiles=${created.profiles} departments=${created.departments} feeds=${created.feeds}`,
    );
    return { dryRun: opts.dryRun === true, created, skippedTenants };
  }

  /** Department type guard for callers holding a free string. */
  static isDepartment(v: string): v is Department {
    return (DEPARTMENTS as readonly string[]).includes(v);
  }
}
