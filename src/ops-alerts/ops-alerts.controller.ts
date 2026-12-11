import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  assertStaffRole,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { OpsIncidentService } from './ops-incident.service';
import { OpsAlertDestinationService } from './ops-alert-destination.service';
import { INCIDENT_SEVERITIES } from './ops-alert.types';

class ResolveAlertDto {
  @IsString() @MinLength(3) @MaxLength(500) note!: string;
}

class CreateDestinationDto {
  @IsString() @MinLength(2) @MaxLength(80) label!: string;
  /** Write-only. Stored encrypted; only the host is ever shown again. */
  @IsString() @MinLength(12) @MaxLength(2048) url!: string;
  @IsOptional() @IsIn(INCIDENT_SEVERITIES) minSeverity?: string;
  /** SUPER_ADMIN only. Omit for a platform destination. */
  @IsOptional() @IsString() @MaxLength(60) tenantId?: string;
}

class UpdateDestinationDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) label?: string;
  @IsOptional() @IsString() @MinLength(12) @MaxLength(2048) url?: string;
  @IsOptional() @IsIn(INCIDENT_SEVERITIES) minSeverity?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

const date = (raw?: string): Date | null => {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Staff notification center, incident history and alert destinations. */
@Controller('ops/alerts')
@UseGuards(RolesGuard)
export class OpsAlertsController {
  constructor(
    private readonly incidents: OpsIncidentService,
    private readonly destinations: OpsAlertDestinationService,
  ) {}

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF')
  @Get()
  list(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') tenantId?: string,
    @Query('status') status?: string,
    @Query('severity') severity?: string,
    @Query('code') code?: string,
    @Query('source') source?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    assertStaffRole(u);
    return this.incidents.list(u, {
      tenantId,
      status,
      severity,
      code,
      source,
      from: date(from),
      to: date(to),
      limit: limit ? Number(limit) || undefined : undefined,
      cursor,
    });
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF')
  @Get('unread-count')
  unread(@CurrentUser() u: AuthUser) {
    assertStaffRole(u);
    return this.incidents.unreadCount(u);
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF')
  @Post('mark-read')
  markRead(@CurrentUser() u: AuthUser) {
    assertStaffRole(u);
    return this.incidents.markRead(u);
  }

  /** Platform-wide: one watchdog serves every tenant, so its health is not a tenant's to read. */
  @Roles('SUPER_ADMIN')
  @Get('watchdog-health')
  watchdogHealth(@CurrentUser() u: AuthUser) {
    assertStaffRole(u);
    return this.incidents.watchdogHealth();
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('destinations')
  listDestinations(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') tenantId?: string,
  ) {
    assertStaffRole(u);
    return this.destinations.list(u, tenantId);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('destinations')
  createDestination(
    @CurrentUser() u: AuthUser,
    @Body() body: CreateDestinationDto,
  ) {
    assertStaffRole(u);
    return this.destinations.create(u, body);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Patch('destinations/:id')
  updateDestination(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() body: UpdateDestinationDto,
  ) {
    assertStaffRole(u);
    return this.destinations.update(u, id, body);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('destinations/:id/test')
  testDestination(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.destinations.sendTest(u, id);
  }

  @Roles('SUPER_ADMIN')
  @Post('destinations/:id/verify')
  verifyDestination(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.destinations.verify(u, id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF')
  @Get(':id')
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.incidents.get(u, id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post(':id/acknowledge')
  acknowledge(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    assertStaffRole(u);
    return this.incidents.acknowledge(u, id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post(':id/resolve')
  resolve(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() body: ResolveAlertDto,
  ) {
    assertStaffRole(u);
    return this.incidents.resolve(u, id, body.note);
  }
}
