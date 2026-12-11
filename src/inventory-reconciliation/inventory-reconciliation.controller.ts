import {
  BadRequestException,
  Controller,
  Get,
  Post,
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
import {
  VERIFICATION_FIELDS,
  type VerificationField,
} from './field-verification';
import { InventoryReconciliationService } from './inventory-reconciliation.service';

const STAFF = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF'] as const;
const DERIVED = ['RECONCILED_BASIC', 'PENDING_RECONCILIATION', 'NOT_COMPUTED'];

/**
 * Inventory reconciliation for the staff console. Every read and the recompute are scoped to
 * the caller's tenant (and rooftop when the caller is bound to one).
 */
@Controller('ops/inventory/reconciliation')
@UseGuards(RolesGuard)
export class InventoryReconciliationController {
  constructor(
    private readonly reconciliation: InventoryReconciliationService,
  ) {}

  private scope(user: AuthUser, tenantId?: string, locationId?: string) {
    assertStaffRole(user);
    return {
      tenantId: resolveTenantId(user, tenantId),
      locationId: resolveLocationScope(user, locationId),
    };
  }

  /** Per store and feed: derived status, per-field pass/fail, failure reasons, duplicates. */
  @Roles(...STAFF)
  @Get()
  report(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.reconciliation.report(this.scope(u, t, l));
  }

  /** Per-vehicle drill-down with each field's verification record and evidence. */
  @Roles(...STAFF)
  @Get('vehicles')
  vehicles(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
    @Query('feedSourceKey') feedSourceKey?: string,
    @Query('derivedStatus') derivedStatus?: string,
    @Query('failing') failing?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
  ) {
    if (derivedStatus && !DERIVED.includes(derivedStatus))
      throw new BadRequestException('Unknown derivedStatus');
    if (
      failing &&
      !(VERIFICATION_FIELDS as readonly string[]).includes(failing)
    )
      throw new BadRequestException('Unknown field');
    const n = limit ? Number(limit) : undefined;
    return this.reconciliation.vehicles(this.scope(u, t, l), {
      feedSourceKey: feedSourceKey?.trim().slice(0, 60) || undefined,
      derivedStatus: derivedStatus || undefined,
      failing: (failing || undefined) as VerificationField | undefined,
      q: q?.trim().slice(0, 60) || undefined,
      limit: n !== undefined && Number.isInteger(n) ? n : undefined,
    });
  }

  /**
   * Recompute field verification for the caller's store from stored data. Reads no feed and
   * contacts no vendor; repeating it changes nothing. Audited.
   */
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('recompute')
  recompute(@CurrentUser() u: AuthUser, @Query('tenantId') t?: string) {
    const scope = this.scope(u, t);
    return this.reconciliation.recompute(
      { tenantId: scope.tenantId },
      { id: u.sub },
    );
  }
}
