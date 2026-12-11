import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  assertStaffRole,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { TestRunService } from './test-run.service';

type CreateBody = {
  label?: unknown;
  purpose?: unknown;
  tenantId?: string | null;
  platformWide?: boolean;
  ttlMinutes?: unknown;
  testLeadDestination?: unknown;
};

/** Test-traffic administration. SUPER_ADMIN and ADMIN only. */
@Controller('admin/test-traffic')
@UseGuards(RolesGuard)
export class TestTrafficController {
  constructor(private readonly runs: TestRunService) {}

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('runs')
  list(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    assertStaffRole(user);
    return this.runs.list(user, tenantId);
  }

  /** Returns the signed token ONCE. It is not stored. */
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('runs')
  create(@CurrentUser() user: AuthUser, @Body() body: CreateBody) {
    assertStaffRole(user);
    return this.runs.create(user, body ?? {});
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('runs/:id/revoke')
  revoke(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertStaffRole(user);
    return this.runs.revoke(user, id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('classifications')
  classifications(
    @CurrentUser() user: AuthUser,
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(user);
    return this.runs.manualClassifications(user, tenantId);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('conversations/:id/classify')
  classify(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { reason?: unknown; evidence?: unknown },
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(user);
    return this.runs.classifyConversation(user, id, body ?? {}, tenantId);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('conversations/:id/unclassify')
  unclassify(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { reason?: unknown },
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(user);
    return this.runs.unclassifyConversation(user, id, body ?? {}, tenantId);
  }
}
