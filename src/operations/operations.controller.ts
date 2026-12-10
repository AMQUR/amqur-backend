import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import {
  assertStaffRole,
  CurrentUser,
  resolveLocationScope,
  resolveTenantId,
} from '../common/decorators/current-user.decorator';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { OperationsService } from './operations.service';
import { ConversationIdService } from '../chat/conversation-id.service';
import { TurnLockService } from '../chat/turn-lock.service';
import { CreditDestinationAdminService } from '../finance/credit-destination-admin.service';
import { CREDIT_LINK_TYPES } from '../finance/credit-destination';
import {
  FinanceRequestService,
  STAFF_FINANCE_STATUSES,
} from '../finance/finance-request.service';
import {
  PartsInquiryService,
  STAFF_PARTS_STATUSES,
} from '../parts/parts-inquiry.service';
import {
  AppointmentService,
  STAFF_APPOINTMENT_QUEUE_STATUSES,
} from '../appointments/appointment.service';
import { AppointmentStatus, VehicleStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import { RooftopReadinessService } from './rooftop-readiness';
import { AppraisalService } from '../trade/appraisal.service';
import { IsNumber, Max, Min } from 'class-validator';
import type { CreditLinkType } from '../finance/credit-destination';
import { UploadsService } from '../uploads/uploads.service';
import { SystemStatusService } from './system-status.service';

class TextDto {
  @IsString() @MinLength(1) @MaxLength(4000) text!: string;
}
class TransferDto {
  @IsString() toUserId!: string;
}
class ReplayDto {
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) ids!: string[];
}
class LocationOpsDto {
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsObject() storeHours?: Record<string, unknown> | null;
  @IsOptional() @IsObject() departmentHours?: Record<string, unknown> | null;
  @IsOptional() @IsArray() holidayHours?: unknown[];
  @IsOptional() @IsBoolean() verifyHours?: boolean;
  @IsOptional() @IsObject() financialPolicy?: Record<string, unknown>;
  @IsOptional() @IsObject() creditApplication?: Record<string, unknown>;
  @IsOptional() @IsObject() serviceAmenities?: Record<string, unknown> | null;
  /** { quietStart?: "21:00", quietEnd?: "08:00", maxMarketingPer24h?: number } */
  @IsOptional() @IsObject() messagingPolicy?: Record<string, unknown> | null;
}

class CreditDestinationDto {
  /** Write-only. Never echoed back; stored AES-256-GCM encrypted. */
  @IsString() @MinLength(12) @MaxLength(2048) url!: string;
  @IsOptional() @IsString() @MaxLength(60) providerName?: string;
  @IsOptional() @IsString() @MaxLength(60) label?: string;
  @IsOptional() @IsIn(CREDIT_LINK_TYPES) linkType?: CreditLinkType;
  @IsOptional() @IsBoolean() demoPreview?: boolean;
  @IsOptional() @IsBoolean() enable?: boolean;
}
class AiControlDto {
  @IsOptional() @IsBoolean() chat?: boolean;
  @IsOptional() @IsBoolean() llmDisabled?: boolean;
  /** Opt into longer replies; default platform behavior is concise 1–2 sentences. */
  @IsOptional() @IsBoolean() verboseReplies?: boolean;
  /** Optional daypart/rapport; never invents weather/sports. */
  @IsOptional() @IsBoolean() contextualRapport?: boolean;
  /** Owner opt-in round-robin among active staff — default off. */
  @IsOptional() @IsBoolean() roundRobinAssign?: boolean;
  /** Owner opt-in automated follow-up campaigns — still subject to consent/quiet hours; default off. */
  @IsOptional() @IsBoolean() automatedFollowup?: boolean;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}
class AppraisalDto {
  @IsNumber() @Min(1) @Max(500000) amount!: number;
  @IsOptional() @IsString() @MaxLength(200) conditionBasis?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional() @IsBoolean() showToCustomer?: boolean;
}
class OfferDto {
  @IsNumber() @Min(1) @Max(500000) amount!: number;
  @IsNumber() @Min(1) @Max(30) validDays!: number;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}
class CreditAuthorizeDto {
  @IsIn(CREDIT_LINK_TYPES) linkType!: CreditLinkType;
  @IsString() @MinLength(6) @MaxLength(200) evidenceRef!: string;
}

class FinanceRequestPatchDto {
  @IsOptional()
  @IsIn(STAFF_FINANCE_STATUSES)
  status?: (typeof STAFF_FINANCE_STATUSES)[number];
  @IsOptional() @IsString() @MaxLength(4000) notes?: string;
}

class PartsInquiryPatchDto {
  @IsOptional()
  @IsIn(STAFF_PARTS_STATUSES)
  status?: (typeof STAFF_PARTS_STATUSES)[number];
  @IsOptional() @IsString() @MaxLength(4000) notes?: string;
  @IsOptional() @IsBoolean() acknowledgeEscalation?: boolean;
}

class AppointmentRequestPatchDto {
  @IsOptional()
  @IsIn(STAFF_APPOINTMENT_QUEUE_STATUSES)
  status?: AppointmentStatus;
  @IsOptional() @IsString() @MaxLength(4000) notes?: string;
  /** ISO instant when confirming; defaults to requestedAt if omitted. */
  @IsOptional() @IsString() @MaxLength(40) scheduledAt?: string;
  @IsOptional() @IsBoolean() acknowledgeEscalation?: boolean;
  /** Marks no-show / cancelled follow-up as handled — persists on appointment provenance only. */
  @IsOptional() @IsBoolean() acknowledgeMissedRecovery?: boolean;
}

const REPLY_FEEDBACK = [
  'too_long',
  'sounds_robotic',
  'wrong_facts',
  'wrong_question',
  'good_reply',
  'needed_human',
  'unnecessary_weather_sports',
] as const;

class ConversationAttachmentDto {
  @IsString() @MinLength(1) @MaxLength(64) fileId!: string;
}

class ReplyFeedbackDto {
  @IsString() @MinLength(1) @MaxLength(64) conversationId!: string;
  @IsOptional() @IsString() @MaxLength(64) messageId?: string;
  @IsIn(REPLY_FEEDBACK) label!: (typeof REPLY_FEEDBACK)[number];
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

function parseInventoryInteger({ value }: { value: unknown }) {
  return typeof value === 'string' && /^\d+$/.test(value)
    ? Number(value)
    : value;
}

class StaffInventorySearchQuery {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) tenantId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) locationId?: string;
  @IsOptional() @Matches(/^[A-HJ-NPR-Z0-9]{17}$/i) vin?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(40) stock?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) make?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) model?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) trim?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) q?: string;
  @IsOptional() @IsIn(['new', 'used', 'certified']) condition?:
    | 'new'
    | 'used'
    | 'certified';
  @IsOptional() @IsEnum(VehicleStatus) status?: VehicleStatus;
  @IsOptional()
  @Transform(parseInventoryInteger)
  @IsInt()
  @Min(1886)
  @Max(2199)
  year?: number;
  @IsOptional()
  @Transform(parseInventoryInteger)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  minPrice?: number;
  @IsOptional()
  @Transform(parseInventoryInteger)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  maxPrice?: number;
  @IsOptional()
  @Transform(parseInventoryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
  @IsOptional() @Matches(/^[A-Za-z0-9_-]{1,64}$/) cursor?: string;
}

const STAFF = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'STAFF'] as const;

@Controller('ops')
@UseGuards(RolesGuard)
export class OperationsController {
  constructor(
    private readonly ops: OperationsService,
    private readonly creditAdmin: CreditDestinationAdminService,
    private readonly readiness: RooftopReadinessService,
    private readonly appraisals: AppraisalService,
    private readonly uploads: UploadsService,
    private readonly financeRequests: FinanceRequestService,
    private readonly partsInquiries: PartsInquiryService,
    private readonly appointments: AppointmentService,
    private readonly turnLock: TurnLockService,
    private readonly systemStatusService: SystemStatusService,
  ) {}

  // ── trade-in appraisal workflow (staff records; managers issue offers)

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('appraisal-providers')
  appraisalProviders() {
    return this.appraisals.providerStatus();
  }

  @Roles(...STAFF)
  @Get('trades/:id/appraisals')
  listAppraisals(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.appraisals.list(this.scope(u).tenantId, id);
  }

  @Roles(...STAFF)
  @Post('trades/:id/appraisals')
  recordAppraisal(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: AppraisalDto,
  ) {
    return this.appraisals.recordAppraisal(
      this.scope(u).tenantId,
      { id: u.sub, role: u.role },
      id,
      b,
    );
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post('trades/:id/offer')
  issueOffer(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: OfferDto,
  ) {
    return this.appraisals.issueOffer(
      this.scope(u).tenantId,
      { id: u.sub, role: u.role },
      id,
      b,
    );
  }

  /** Group-level five-rooftop readiness scorecard (platform admins only). */
  @Roles('SUPER_ADMIN')
  @Get('group/readiness')
  groupReadiness(@CurrentUser() u: AuthUser) {
    assertStaffRole(u);
    return this.readiness.scorecard();
  }

  private scope(user: AuthUser, tenantId?: string, locationId?: string) {
    assertStaffRole(user);
    return {
      tenantId: resolveTenantId(user, tenantId),
      locationId: resolveLocationScope(user, locationId),
    };
  }

  @Roles(...STAFF)
  @Get('overview')
  overview(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
    @Query('includeSynthetic') includeSynthetic?: string,
  ) {
    return this.ops.overview(this.scope(u, t, l), {
      includeSynthetic: includeSynthetic === 'true',
    });
  }

  /** Latest lead-delivery status per lead, for the Leads list (status only, no contact data). */
  @Roles(...STAFF)
  @Get('leads/delivery-status')
  leadDeliveryStatus(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.leadDeliveryStatus(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('customer-lifecycle')
  customerLifecycle(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.customerLifecycle(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('daily-brief')
  dailyBrief(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.dailyBrief(this.scope(u, t, l));
  }

  /** Keyword explain over verified ops metrics only (manager+). */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('executive/explain')
  executiveExplain(
    @CurrentUser() u: AuthUser,
    @Query('q') q?: string,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.executiveExplain(
      this.scope(u, t, l),
      (q ?? '').slice(0, 200),
    );
  }

  /** Assignable STAFF/MANAGER for manual lead ownership (Command Center). */
  @Roles(...STAFF)
  @Get('users')
  assignableUsers(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.listAssignableStaff(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('queues')
  queues(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.queues(this.scope(u, t, l));
  }

  /** Update finance queue item status / internal notes — does not enable credit links. */
  @Roles(...STAFF)
  @Patch('finance-requests/:id')
  patchFinanceRequest(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: FinanceRequestPatchDto,
    @Query('locationId') l?: string,
  ) {
    const s = this.scope(u, undefined, l);
    return this.financeRequests.updateStaff(
      s.tenantId,
      s.locationId,
      id,
      u.sub,
      { status: b.status, notes: b.notes },
    );
  }

  /** Update parts queue item status / notes; optional PARTS_ADVISOR ack — never verifies fitment/price. */
  @Roles(...STAFF)
  @Patch('parts-inquiries/:id')
  patchPartsInquiry(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: PartsInquiryPatchDto,
    @Query('locationId') l?: string,
  ) {
    const s = this.scope(u, undefined, l);
    return this.partsInquiries.updateStaff(
      s.tenantId,
      s.locationId,
      id,
      u.sub,
      {
        status: b.status,
        notes: b.notes,
        acknowledgeEscalation: b.acknowledgeEscalation,
      },
    );
  }

  /** Update service / appointment queue item — staff notes and lifecycle only (no RO status). */
  @Roles(...STAFF)
  @Patch('appointment-requests/:id')
  patchAppointmentRequest(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: AppointmentRequestPatchDto,
    @Query('locationId') l?: string,
  ) {
    const s = this.scope(u, undefined, l);
    return this.appointments.updateStaff(s.tenantId, s.locationId, id, u.sub, {
      status: b.status,
      notes: b.notes,
      scheduledAt: b.scheduledAt,
      acknowledgeEscalation: b.acknowledgeEscalation,
      acknowledgeMissedRecovery: b.acknowledgeMissedRecovery,
    });
  }

  @Roles(...STAFF)
  @Get('satisfaction')
  satisfaction(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.satisfaction(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('missed-opportunities')
  missedOpportunities(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.missedOpportunities(this.scope(u, t, l));
  }

  /** Recent knowledge_miss analytics for Knowledge page triage (manager+). */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('knowledge-misses')
  knowledgeMisses(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.recentKnowledgeMisses(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('appointment-outcomes')
  appointmentOutcomes(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.appointmentOutcomes(this.scope(u, t, l));
  }

  @Roles(...STAFF)
  @Get('inbox')
  inbox(
    @CurrentUser() u: AuthUser,
    @Query('q') q?: string,
    @Query('handoff') handoff?: 'open' | 'all',
    @Query('mine') mine?: string,
    @Query('cursor') cursor?: string,
    @Query('locationId') l?: string,
    @Query('tenantId') t?: string,
  ) {
    return this.ops.inbox(this.scope(u, t, l), {
      q: q?.slice(0, 100),
      handoff,
      assignedTo: mine === 'true' ? u.sub : undefined,
      cursor,
    });
  }

  @Roles(...STAFF)
  @Get('conversations/:id')
  conversation(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ops.conversation(this.scope(u), id);
  }

  private async withConversationTurn<T>(
    user: AuthUser,
    id: string,
    action: (scope: ReturnType<OperationsController['scope']>) => Promise<T>,
  ): Promise<T> {
    const scope = this.scope(user);
    const externalKey = await this.ops.conversationExternalKey(scope, id);
    return this.turnLock.run(`${scope.tenantId}:${externalKey}`, () =>
      action(scope),
    );
  }

  @Roles(...STAFF)
  @Post('conversations/:id/takeover')
  takeover(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.withConversationTurn(u, id, (scope) =>
      this.ops.takeover(scope, id, u.sub),
    );
  }

  @Roles(...STAFF)
  @Post('conversations/:id/transfer')
  transfer(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: TransferDto,
  ) {
    return this.withConversationTurn(u, id, (scope) =>
      this.ops.transfer(scope, id, u.sub, b.toUserId, u.role),
    );
  }

  @Roles(...STAFF)
  @Post('conversations/:id/release')
  release(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.withConversationTurn(u, id, (scope) =>
      this.ops.release(scope, id, u.sub),
    );
  }

  @Roles(...STAFF)
  @Post('conversations/:id/reply')
  reply(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: TextDto,
  ) {
    return this.withConversationTurn(u, id, (scope) =>
      this.ops.staffReply(scope, id, u.sub, b.text),
    );
  }

  @Roles(...STAFF)
  @Post('conversations/:id/notes')
  note(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: TextDto,
  ) {
    return this.ops.note(this.scope(u), id, u.sub, b.text);
  }

  @Roles(...STAFF)
  @Get('search')
  search(
    @CurrentUser() u: AuthUser,
    @Query('q') q: string,
    @Query('locationId') l?: string,
  ) {
    return this.ops.search(
      this.scope(u, undefined, l),
      (q ?? '').slice(0, 100),
    );
  }

  /** Inventory browse — same Vehicle rows chat uses; status/price are never inferred. */
  @Roles(...STAFF)
  @Get('inventory')
  inventory(
    @CurrentUser() u: AuthUser,
    @Query('locationId') l?: string,
    @Query('vin') vin?: string,
    @Query('stock') stock?: string,
    @Query('make') make?: string,
    @Query('model') model?: string,
    @Query('q') q?: string,
  ) {
    return this.ops.listInventory(this.scope(u, undefined, l), {
      vin: vin?.trim().slice(0, 20),
      stock: stock?.trim().slice(0, 40),
      make: make?.trim().slice(0, 60),
      model: model?.trim().slice(0, 60),
      q: q?.trim().slice(0, 100),
    });
  }

  /** Paginated, staff-only vehicle details and counts with explicit filters. */
  @Roles(...STAFF)
  @Get('inventory/search')
  searchInventory(
    @CurrentUser() u: AuthUser,
    @Query() query: StaffInventorySearchQuery,
  ) {
    const { tenantId, locationId, ...filters } = query;
    if (
      filters.minPrice !== undefined &&
      filters.maxPrice !== undefined &&
      filters.minPrice > filters.maxPrice
    ) {
      throw new BadRequestException('minPrice must not exceed maxPrice');
    }
    return this.ops.searchInventory(
      this.scope(u, tenantId, locationId),
      filters,
    );
  }

  /** Import history + Dial Difference SFTP flag/credential presence (no secrets). */
  @Roles(...STAFF)
  @Get('inventory/health')
  inventoryHealth(@CurrentUser() u: AuthUser, @Query('locationId') l?: string) {
    return this.ops.inventoryHealth(this.scope(u, undefined, l));
  }

  /**
   * Platform health for managers: release, readiness, worker liveness, feeds, lead delivery,
   * unnotified handoffs, dead letters and the watchdog's current conditions. Tenant staff see
   * their own tenant (and rooftop when bound); a platform admin sees every tenant unless
   * ?tenantId= narrows it. Counts, ids and ages only.
   */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('system-status')
  systemStatus(
    @CurrentUser() u: AuthUser,
    @Query('tenantId') t?: string,
    @Query('locationId') l?: string,
  ) {
    assertStaffRole(u);
    return this.systemStatusService.status({
      tenantId: u.role === 'SUPER_ADMIN' && !t ? null : resolveTenantId(u, t),
      locationId: resolveLocationScope(u, l),
    });
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('integrations')
  integrations(@CurrentUser() u: AuthUser, @Query('locationId') l?: string) {
    return this.ops.integrations(this.scope(u, undefined, l));
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('outbox/dead')
  dead(@CurrentUser() u: AuthUser) {
    return this.ops.deadLetters(this.scope(u));
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('outbox/replay')
  replay(@CurrentUser() u: AuthUser, @Body() b: ReplayDto) {
    return this.ops.replay(this.scope(u), b.ids, u.sub);
  }

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('locations/:id/settings')
  settings(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const s = this.scope(u, undefined, id);
    return this.ops.locationSettings(s.tenantId, s.locationId ?? id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('ai/status')
  aiStatus(@CurrentUser() u: AuthUser) {
    return this.ops.aiStatus(u.tenantId);
  }

  /** Unified, read-only customer timeline within the caller's store (exact phone/email). */
  @Roles(...STAFF)
  @Get('customers/profile')
  customerProfile(
    @CurrentUser() u: AuthUser,
    @Query('phone') phone?: string,
    @Query('email') email?: string,
  ) {
    return this.ops.customerProfile(this.scope(u), { phone, email });
  }

  /** Attach an existing CLEAN upload to this conversation (tenant-scoped). */
  @Roles(...STAFF)
  @Post('conversations/:id/attachments')
  attachConversationFile(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: ConversationAttachmentDto,
  ) {
    const { tenantId } = this.scope(u);
    return this.uploads.attachToConversation({
      tenantId,
      conversationId: id,
      fileId: b.fileId,
    });
  }

  @Roles(...STAFF)
  @Get('conversations/:id/attachments')
  listConversationAttachments(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
  ) {
    const { tenantId } = this.scope(u);
    return this.uploads.listConversationAttachments(tenantId, id);
  }

  /** Staff feedback on an AI reply (Conversation Studio teaching signal). Never auto-publishes. */
  @Roles(...STAFF)
  @Post('conversations/:id/reply-feedback')
  replyFeedback(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: ReplyFeedbackDto,
  ) {
    return this.ops.recordReplyFeedback(this.scope(u), u.sub, {
      conversationId: id,
      messageId: b.messageId,
      label: b.label,
      note: b.note,
    });
  }

  /** Conversation Studio + emergency AI controls for a rooftop. */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('locations/:id/ai-control')
  getAiControl(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const s = this.scope(u, undefined, id);
    return this.ops.getAiControl(s.tenantId, s.locationId ?? id);
  }

  /** Emergency kill switch — managers can stop the AI for their rooftop instantly. */
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Post('locations/:id/ai-control')
  aiControl(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: AiControlDto,
  ) {
    const s = this.scope(u, undefined, id);
    return this.ops.setAiControl(s.tenantId, s.locationId ?? id, u.sub, b);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Patch('locations/:id/settings')
  updateSettings(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: LocationOpsDto,
  ) {
    const s = this.scope(u, undefined, id);
    return this.ops.updateLocationSettings(
      s.tenantId,
      s.locationId ?? id,
      u.sub,
      b,
    );
  }

  // ── secure credit-application destination (no redeploy; URL is write-only)

  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @Get('locations/:id/credit-application')
  creditStatus(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const s = this.scope(u, undefined, id);
    return this.creditAdmin.status(s.tenantId, s.locationId ?? id);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Put('locations/:id/credit-application/destination')
  creditConfigure(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: CreditDestinationDto,
  ) {
    const s = this.scope(u, undefined, id);
    return this.creditAdmin.configure(s.tenantId, s.locationId ?? id, u.sub, b);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('locations/:id/credit-application/authorize')
  creditAuthorize(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: CreditAuthorizeDto,
  ) {
    const s = this.scope(u, undefined, id);
    return this.creditAdmin.authorize(s.tenantId, s.locationId ?? id, u.sub, b);
  }

  @Roles('SUPER_ADMIN', 'ADMIN')
  @Post('locations/:id/credit-application/disable')
  creditDisable(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const s = this.scope(u, undefined, id);
    return this.creditAdmin.disable(s.tenantId, s.locationId ?? id, u.sub);
  }
}

/** Widget-facing: staff replies / system events for the current (signed) conversation. */
@Controller('chat')
export class WidgetLiveController {
  constructor(
    private readonly ops: OperationsService,
    private readonly ids: ConversationIdService,
  ) {}

  @Get('live')
  live(
    @Req() req: { user?: { role?: string; tenantId?: string } },
    @Query('conversationId') conversationId: string,
    @Query('after') after?: string,
  ) {
    const user = req.user;
    if (user?.role !== 'widget' || !user.tenantId)
      throw new UnauthorizedException();
    if (!this.ids.verify(user.tenantId, conversationId))
      return { messages: [], aiPaused: false, handoffState: 'AI' };
    return this.ops.widgetMessagesSince(user.tenantId, conversationId, after);
  }
}
