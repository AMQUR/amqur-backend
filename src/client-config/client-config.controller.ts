import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import {
  assertStaffRole,
  CurrentUser,
  resolveLocationScope,
  resolveTenantId,
} from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { ClientConfigService } from './client-config.service';
import { ConfigAuditService } from './config-audit.service';
import {
  AiAgentDto,
  AssignClientDto,
  BrandingDto,
  ClientMemberDto,
  CreateClientDto,
  CreateFeedAssignmentDto,
  CreateHandoffRecipientDto,
  CreateOriginDto,
  DealershipProfileDto,
  DepartmentDto,
  FeatureFlagsDto,
  ImportLegacyRecipientsDto,
  IntegrationSettingsDto,
  LeadRouteDto,
  LeadRouteEnabledDto,
  OnboardClientDealershipDto,
  ReasonDto,
  SeedDefaultsDto,
  UpdateClientDto,
  UpdateFeedAssignmentDto,
  UpdateHandoffRecipientDto,
  UpdateOriginDto,
  UpdateUserPermissionDto,
  VerifyHandoffRecipientDto,
} from './client-config.dto';

const READ = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'] as const;
const WRITE = ['SUPER_ADMIN', 'ADMIN'] as const;

/**
 * Staff API for client configuration, under /ops/config.
 *
 * Authorization: SUPER_ADMIN manages clients and may act on any dealership (?tenantId=);
 * ADMIN manages their own dealership; MANAGER reads only. The tenant always comes from the JWT
 * (resolveTenantId) — an ADMIN naming another tenant gets 403. Every write is audited.
 */
@Controller('ops/config')
@UseGuards(RolesGuard)
export class ClientConfigController {
  constructor(
    private readonly config: ClientConfigService,
    private readonly audit: ConfigAuditService,
  ) {}

  private tenant(u: AuthUser, tenantId?: string): string {
    assertStaffRole(u);
    return resolveTenantId(u, tenantId);
  }
  private actor(u: AuthUser) {
    return { sub: u.sub, role: u.role };
  }
  private all(u: AuthUser, tenantId?: string) {
    return u.role === 'SUPER_ADMIN' && !tenantId;
  }

  // ── clients

  @Roles(...READ)
  @Get('clients')
  clients(@CurrentUser() u: AuthUser) {
    return this.config.listClients({
      all: u.role === 'SUPER_ADMIN',
      tenantId: this.tenant(u),
    });
  }

  @Roles('SUPER_ADMIN')
  @Post('clients')
  createClient(@CurrentUser() u: AuthUser, @Body() b: CreateClientDto) {
    assertStaffRole(u);
    return this.config.createClient(b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Patch('clients/:id')
  updateClient(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: UpdateClientDto,
  ) {
    assertStaffRole(u);
    return this.config.updateClient(id, b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Get('clients/:id/members')
  clientMembers(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.config.listClientMembers(id);
  }

  @Roles('SUPER_ADMIN')
  @Put('clients/:id/members')
  setClientMember(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: ClientMemberDto,
  ) {
    assertStaffRole(u);
    return this.config.setClientMember(id, b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Delete('clients/:id/members/:userId')
  removeClientMember(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    assertStaffRole(u);
    return this.config.removeClientMember(id, userId, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Get('clients/:id/audit')
  clientAudit(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.audit.listForClient(id);
  }

  // ── dealerships

  @Roles(...READ)
  @Get('dealerships')
  dealerships(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('clientId') clientId?: string,
  ) {
    return this.config.listDealerships({
      all: this.all(u, t),
      tenantId: this.tenant(u, t),
      clientId: u.role === 'SUPER_ADMIN' ? clientId : undefined,
    });
  }

  @Roles(...WRITE)
  @Put('dealerships/profile')
  upsertProfile(
    @CurrentUser() u: AuthUser,
    @Body() b: DealershipProfileDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.upsertDealershipProfile(
      this.tenant(u, t),
      b,
      this.actor(u),
    );
  }

  @Roles('SUPER_ADMIN')
  @Patch('dealerships/:tenantId/client')
  assignClient(
    @CurrentUser() u: AuthUser,
    @Param('tenantId') tenantId: string,
    @Body() b: AssignClientDto,
  ) {
    assertStaffRole(u);
    return this.config.assignClient(
      tenantId,
      b.dealerGroupId ?? null,
      this.actor(u),
    );
  }

  @Roles(...READ)
  @Get('resolved')
  resolved(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.resolved(this.tenant(u, t));
  }

  // ── onboarding

  @Roles('SUPER_ADMIN')
  @Post('onboarding')
  onboard(@CurrentUser() u: AuthUser, @Body() b: OnboardClientDealershipDto) {
    assertStaffRole(u);
    return this.config.onboard(b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Post('seed-defaults')
  seed(@CurrentUser() u: AuthUser, @Body() b: SeedDefaultsDto) {
    assertStaffRole(u);
    return this.config.seedDefaults({ dryRun: b.dryRun }, this.actor(u));
  }

  // ── branding

  @Roles(...READ)
  @Get('branding')
  branding(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.getBranding(this.tenant(u, t));
  }

  @Roles(...WRITE)
  @Patch('branding')
  updateBranding(
    @CurrentUser() u: AuthUser,
    @Body() b: BrandingDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateBranding(this.tenant(u, t), b, this.actor(u));
  }

  // ── feature flags

  @Roles(...READ)
  @Get('feature-flags')
  featureFlags(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.config.getFeatureFlags(
      this.tenant(u, t),
      resolveLocationScope(u, l),
    );
  }

  @Roles(...WRITE)
  @Patch('feature-flags')
  updateFeatureFlags(
    @CurrentUser() u: AuthUser,
    @Body() b: FeatureFlagsDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateFeatureFlags(this.tenant(u, t), b, this.actor(u));
  }

  // ── website origins

  @Roles(...READ)
  @Get('origins')
  origins(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.listOrigins(this.tenant(u, t));
  }

  @Roles(...WRITE)
  @Post('origins')
  addOrigin(
    @CurrentUser() u: AuthUser,
    @Body() b: CreateOriginDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.addOrigin(this.tenant(u, t), b, this.actor(u));
  }

  @Roles(...WRITE)
  @Patch('origins/:id')
  updateOrigin(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: UpdateOriginDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateOrigin(this.tenant(u, t), id, b, this.actor(u));
  }

  @Roles(...WRITE)
  @Delete('origins/:id')
  removeOrigin(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: ReasonDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.removeOrigin(
      this.tenant(u, t),
      id,
      b.reason,
      this.actor(u),
    );
  }

  // ── inventory sources (mapping a feed to a dealership is platform-only)

  @Roles(...READ)
  @Get('inventory-sources')
  inventorySources(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.listFeedAssignments({
      all: this.all(u, t),
      tenantId: this.tenant(u, t),
    });
  }

  @Roles('SUPER_ADMIN')
  @Post('inventory-sources')
  createInventorySource(
    @CurrentUser() u: AuthUser,
    @Body() b: CreateFeedAssignmentDto,
  ) {
    assertStaffRole(u);
    return this.config.createFeedAssignment(b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Patch('inventory-sources/:id')
  updateInventorySource(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: UpdateFeedAssignmentDto,
  ) {
    assertStaffRole(u);
    return this.config.updateFeedAssignment(id, b, this.actor(u));
  }

  @Roles('SUPER_ADMIN')
  @Delete('inventory-sources/:id')
  deleteInventorySource(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: ReasonDto,
  ) {
    assertStaffRole(u);
    return this.config.deleteFeedAssignment(id, b.reason, this.actor(u));
  }

  // ── lead routing

  @Roles(...READ)
  @Get('lead-routes')
  leadRoutes(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.config.listLeadRoutes(
      this.tenant(u, t),
      resolveLocationScope(u, l),
    );
  }

  @Roles(...WRITE)
  @Put('lead-routes')
  configureLeadRoute(
    @CurrentUser() u: AuthUser,
    @Body() b: LeadRouteDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.configureLeadRoute(this.tenant(u, t), b, this.actor(u));
  }

  @Roles(...WRITE)
  @Patch('lead-routes/:id')
  setLeadRouteEnabled(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: LeadRouteEnabledDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.setLeadRouteEnabled(
      this.tenant(u, t),
      id,
      b.enabled,
      b.reason,
      this.actor(u),
    );
  }

  // ── department routing

  @Roles(...READ)
  @Get('departments')
  departments(
    @CurrentUser() u: AuthUser,
    @Query('locationId') l?: string,
    @Query('tenantId') t?: string,
  ) {
    const locationId = resolveLocationScope(u, l);
    if (!locationId) throw new BadRequestException('locationId is required');
    return this.config.listDepartments(this.tenant(u, t), locationId);
  }

  @Roles(...WRITE)
  @Put('departments')
  upsertDepartment(
    @CurrentUser() u: AuthUser,
    @Body() b: DepartmentDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.upsertDepartment(this.tenant(u, t), b, this.actor(u));
  }

  // ── handoff / escalation recipients

  @Roles(...READ)
  @Get('handoff-recipients')
  handoffRecipients(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.config.listHandoffRecipients(
      this.tenant(u, t),
      resolveLocationScope(u, l),
    );
  }

  @Roles(...WRITE)
  @Post('handoff-recipients')
  addHandoffRecipient(
    @CurrentUser() u: AuthUser,
    @Body() b: CreateHandoffRecipientDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.addHandoffRecipient(this.tenant(u, t), b, this.actor(u));
  }

  @Roles(...WRITE)
  @Post('handoff-recipients/import-legacy')
  importLegacyRecipients(
    @CurrentUser() u: AuthUser,
    @Body() b: ImportLegacyRecipientsDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.importLegacyRecipients(
      this.tenant(u, t),
      b.locationId,
      this.actor(u),
    );
  }

  @Roles(...WRITE)
  @Patch('handoff-recipients/:id')
  updateHandoffRecipient(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: UpdateHandoffRecipientDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateHandoffRecipient(
      this.tenant(u, t),
      id,
      b,
      this.actor(u),
    );
  }

  @Roles(...WRITE)
  @Post('handoff-recipients/:id/verify')
  verifyHandoffRecipient(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: VerifyHandoffRecipientDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.verifyHandoffRecipient(
      this.tenant(u, t),
      id,
      b,
      this.actor(u),
    );
  }

  @Roles(...WRITE)
  @Delete('handoff-recipients/:id')
  removeHandoffRecipient(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('tenantId') t?: string,
  ) {
    return this.config.removeHandoffRecipient(
      this.tenant(u, t),
      id,
      this.actor(u),
    );
  }

  // ── user permissions

  @Roles(...READ)
  @Get('users')
  users(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.listUsers(this.tenant(u, t));
  }

  @Roles(...WRITE)
  @Patch('users/:id')
  updateUser(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: UpdateUserPermissionDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateUserPermission(
      this.tenant(u, t),
      id,
      b,
      this.actor(u),
    );
  }

  // ── AI agent configuration

  @Roles(...READ)
  @Get('ai-agent')
  aiAgent(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    return this.config.getAiAgent(this.tenant(u, t));
  }

  @Roles(...WRITE)
  @Patch('ai-agent')
  updateAiAgent(
    @CurrentUser() u: AuthUser,
    @Body() b: AiAgentDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateAiAgent(this.tenant(u, t), b, this.actor(u));
  }

  // ── integration settings (non-secret)

  @Roles(...READ)
  @Get('integration-settings')
  integrationSettings(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
  ) {
    return this.config.listIntegrationSettings(this.tenant(u, t));
  }

  @Roles(...WRITE)
  @Patch('integration-settings/:id')
  updateIntegrationSettings(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: IntegrationSettingsDto,
    @Query('tenantId') t?: string,
  ) {
    return this.config.updateIntegrationSettings(
      this.tenant(u, t),
      id,
      b,
      this.actor(u),
    );
  }

  // ── audit history

  @Roles(...READ)
  @Get('audit')
  auditHistory(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('entity') entity?: string,
    @Query('entityId') entityId?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return this.audit.listForTenant(this.tenant(u, t), {
      entity: entity?.slice(0, 60),
      entityId: entityId?.slice(0, 64),
      limit: limit && /^\d+$/.test(limit) ? Number(limit) : undefined,
      before,
    });
  }
}
