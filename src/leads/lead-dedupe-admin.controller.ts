import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  assertStaffRole,
  CurrentUser,
  resolveLocationScope,
  resolveTenantId,
} from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { LeadDedupeService } from './lead-dedupe.service';
import { LeadsService } from './leads.service';
import { CrmSyncService } from '../integrations/crm/crm-sync.service';
import {
  DEDUPE_WINDOW_DEFAULT_HOURS,
  DEDUPE_WINDOW_MAX_HOURS,
  DEDUPE_WINDOW_MIN_HOURS,
} from './lead-dedupe';

/**
 * Staff visibility and override for cross-conversation lead dedupe (docs/LEAD_DEDUPE.md).
 * Overrides are MANAGER and above, audited, and go through the normal delivery path.
 */
@Controller('leads/dedupe')
@UseGuards(RolesGuard)
export class LeadDedupeAdminController {
  constructor(
    private readonly dedupe: LeadDedupeService,
    private readonly leads: LeadsService,
    private readonly crmSync: CrmSyncService,
  ) {}

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF')
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('tenantId') tenantId?: string,
    @Query('locationId') locationId?: string,
    @Query('includeSynthetic') includeSynthetic?: string,
    @Query('includeResolved') includeResolved?: string,
  ) {
    assertStaffRole(user);
    return this.dedupe.listSuppressed(
      resolveTenantId(user, tenantId),
      resolveLocationScope(user, locationId),
      {
        includeSynthetic: includeSynthetic === 'true',
        includeResolved: includeResolved === 'true',
      },
    );
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('config')
  async config(
    @CurrentUser() user: AuthUser,
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(user);
    return {
      ...(await this.dedupe.config(resolveTenantId(user, tenantId))),
      bounds: {
        minHours: DEDUPE_WINDOW_MIN_HOURS,
        maxHours: DEDUPE_WINDOW_MAX_HOURS,
        defaultHours: DEDUPE_WINDOW_DEFAULT_HOURS,
      },
    };
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Put('config')
  setConfig(
    @CurrentUser() user: AuthUser,
    @Body() body: { enabled?: unknown; windowHours?: unknown },
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(user);
    return this.dedupe.setConfig(
      resolveTenantId(user, tenantId),
      user.sub,
      body ?? {},
    );
  }

  /** Create the conversation's own lead and send it through the normal delivery path. */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post(':id/deliver-anyway')
  deliverAnyway(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { reason?: unknown },
    @Query('tenantId') tenantId?: string,
  ) {
    return this.resolve(user, id, 'DELIVER_ANYWAY', body, tenantId);
  }

  /** Create the conversation's own lead (a separate person/opportunity) without sending now. */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post(':id/split')
  split(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { reason?: unknown },
    @Query('tenantId') tenantId?: string,
  ) {
    return this.resolve(user, id, 'SPLIT', body, tenantId);
  }

  private async resolve(
    user: AuthUser,
    id: string,
    resolution: 'DELIVER_ANYWAY' | 'SPLIT',
    body: { reason?: unknown } | undefined,
    tenantId?: string,
  ) {
    assertStaffRole(user);
    const scoped = resolveTenantId(user, tenantId);
    const loc = resolveLocationScope(user);
    const reason =
      typeof body?.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    const e = await this.dedupe.engagementForOverride(scoped, loc, id);
    // Claim first (compare-and-set + audit), so two operators cannot both act on one row.
    await this.dedupe.markResolved({
      tenantId: scoped,
      engagementId: e.id,
      resolution,
      actorUserId: user.sub,
      metadata: {
        matchedLeadId: e.leadId,
        conversationId: e.conversationId,
        ...(reason ? { reason } : {}),
      },
    });
    const lead = await this.leads.createFromEngagement(e, resolution);
    await this.dedupe.setResultLead(scoped, e.id, lead.id);
    // "Deliver anyway" uses exactly the path a new lead takes: every gate still applies, and
    // the result says what was actually queued — it is not a claim of delivery.
    const routed =
      resolution === 'DELIVER_ANYWAY'
        ? await this.crmSync.onLeadChanged(
            scoped,
            lead.locationId,
            lead.id,
            'lead.created',
          )
        : null;
    return {
      engagementId: e.id,
      resolution,
      leadId: lead.id,
      delivery: routed
        ? { queued: routed.queued, routes: routed.routes }
        : { queued: false, routes: [] },
    };
  }
}
