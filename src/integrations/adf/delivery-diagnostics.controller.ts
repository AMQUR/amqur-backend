import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  assertStaffRole,
  CurrentUser,
  resolveLocationScope,
  resolveTenantId,
} from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { DeliveryDiagnosticsService } from './delivery-diagnostics.service';

const STAFF = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF'] as const;

/**
 * Staff-only delivery diagnostics. Tenant comes from the JWT (SUPER_ADMIN may pass
 * ?tenantId=); location-bound staff are confined to their rooftop; another tenant's delivery
 * or route is a 404. Destinations are masked (`l***@store-domain`) for everyone below ADMIN.
 */
@Controller('ops/lead-delivery-diagnostics')
@UseGuards(RolesGuard)
export class DeliveryDiagnosticsController {
  constructor(private readonly diagnostics: DeliveryDiagnosticsService) {}

  private scope(user: AuthUser, tenantId?: string, locationId?: string) {
    assertStaffRole(user);
    return {
      tenantId: resolveTenantId(user, tenantId),
      locationId: resolveLocationScope(user, locationId),
    };
  }

  /** Configuration health: what is set and when evidence last arrived. Never a value. */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('health')
  health(@CurrentUser() u: AuthUser) {
    assertStaffRole(u);
    return this.diagnostics.health();
  }

  @Roles(...STAFF)
  @Get('summary')
  summary(
    @CurrentUser() u: AuthUser,
    @Query('days') days?: string,
    @Query('locationId') locationId?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.diagnostics.summary(
      this.scope(u, tenantId, locationId),
      u.role,
      Number(days) || 30,
    );
  }

  @Roles(...STAFF)
  @Get('deliveries/:id')
  timeline(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.diagnostics.timeline(this.scope(u, tenantId), id, u.role);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('routes/:id/review-cleared')
  clearReview(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.diagnostics.clearRouteReview(
      this.scope(u, tenantId),
      id,
      u.sub,
    );
  }
}
