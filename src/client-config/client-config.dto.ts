import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { OnboardDealershipDto } from '../onboarding/dto/onboard-dealership.dto';
import {
  CLIENT_STATUSES,
  DEPARTMENTS,
  FEED_CONDITIONS,
  FEED_PROVIDERS,
  HANDOFF_DEPARTMENTS,
} from './client-config.types';
import type {
  ClientStatus,
  Department,
  FeedCondition,
  FeedProvider,
  HandoffDepartment,
} from './client-config.types';

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const PHONE = /^[0-9()+.\- ]{7,24}$/;

export class CreateClientDto {
  @Matches(SLUG) slug!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsIn(CLIENT_STATUSES) status?: ClientStatus;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class UpdateClientDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsIn(CLIENT_STATUSES) status?: ClientStatus;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  /** Tenant id of the client's group website, or null to clear it. */
  @IsOptional() @IsString() @MaxLength(64) groupSiteTenantId?: string | null;
}

export class ClientMemberDto {
  @IsString() @MinLength(1) @MaxLength(64) userId!: string;
  @IsIn(['GROUP_VIEWER', 'GROUP_ADMIN']) role!: 'GROUP_VIEWER' | 'GROUP_ADMIN';
}

export class AssignClientDto {
  /** Dealer group id, or null to detach the dealership from its client. */
  @IsOptional() @IsString() @MaxLength(64) dealerGroupId?: string | null;
}

export class DealershipProfileDto {
  @IsOptional() @IsString() @MaxLength(64) locationId?: string | null;
  @IsString() @Matches(/^[a-z0-9][a-z0-9-]{0,62}$/) rooftopId!: string;
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  sourceRecordId?: string;
  @IsString() @MinLength(2) @MaxLength(120) displayName!: string;
  @IsOptional() @IsString() @MaxLength(80) sideOfTown?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  brands?: string[];
  @IsOptional() @IsString() @MaxLength(200) address?: string;
  @IsOptional() @IsString() @MaxLength(80) websitePlatform?: string;
  /** { home, newInventory, … } → https URL. Unknown keys and non-https URLs are refused. */
  @IsOptional() @IsObject() links?: Record<string, string>;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MinLength(3, { each: true })
  @MaxLength(60, { each: true })
  aliases?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(999) sortOrder?: number;
  /** Where these facts come from (a document, a page, who confirmed them). */
  @IsString() @MinLength(3) @MaxLength(200) source!: string;
  @Matches(ISO_DATE) asOf!: string;
  /** "I checked these facts against the source." Without it the profile is saved unverified. */
  @IsOptional() @IsBoolean() verify?: boolean;
}

export class BrandingDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  assistantDisplayName?: string;
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  welcomeMessage?: string;
  @IsOptional() @Matches(HEX) primaryColor?: string;
  @IsOptional() @Matches(HEX) accentColor?: string;
  @IsOptional() @IsString() @MaxLength(500) logoUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(120) logoAlt?: string | null;
  @IsOptional() @IsString() @MaxLength(500) launcherIconUrl?: string | null;
  @IsOptional() @Matches(PHONE) phone?: string | null;
  @IsOptional() @IsString() @MaxLength(500) websiteUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(500) privacyUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(500) termsUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(400) escalationMessage?: string;
  @IsOptional() @IsString() @MaxLength(600) disclaimerText?: string;
  @IsOptional() @IsIn(['neutral', 'showroom']) theme?: string | null;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class FeatureFlagsDto {
  @IsIn(['tenant', 'location']) scope!: 'tenant' | 'location';
  @IsOptional() @IsString() @MaxLength(64) locationId?: string;
  /** flag → true | false, or null to remove the override at this scope. */
  @IsObject() flags!: Record<string, boolean | null>;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class CreateOriginDto {
  @IsString() @MinLength(8) @MaxLength(255) origin!: string;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class UpdateOriginDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class ReasonDto {
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class CreateFeedAssignmentDto {
  @IsString() @MinLength(1) @MaxLength(64) tenantId!: string;
  @IsString() @MinLength(1) @MaxLength(64) locationId!: string;
  @IsOptional() @IsIn(FEED_PROVIDERS) provider?: FeedProvider;
  @Matches(/^[a-z0-9_]{2,40}\/(new|used)$/) sourceKey!: string;
  @Matches(/^[a-z0-9_]{2,80}$/) dealerId!: string;
  @Matches(/^\/[a-z0-9_]{2,40}\/(new|used)$/) remoteDir!: string;
  @IsIn(FEED_CONDITIONS) condition!: FeedCondition;
  @IsString() @MinLength(2) @MaxLength(120) displayName!: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

export class UpdateFeedAssignmentDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) displayName?: string;
  @IsOptional() @Matches(/^[a-z0-9_]{2,80}$/) dealerId?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class LeadRouteDto {
  @IsString() @MinLength(1) @MaxLength(64) locationId!: string;
  @IsIn(DEPARTMENTS) department!: Department;
  /** Write-only. Stored encrypted; never returned. */
  @IsEmail() @MaxLength(254) address!: string;
  @IsIn(['SANDBOX', 'PRODUCTION']) environment!: 'SANDBOX' | 'PRODUCTION';
  @IsOptional() @IsIn(['XML_BODY', 'XML_ATTACHMENT']) format?:
    | 'XML_BODY'
    | 'XML_ATTACHMENT';
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class LeadRouteEnabledDto {
  @IsBoolean() enabled!: boolean;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class DepartmentDto {
  @IsString() @MinLength(1) @MaxLength(64) locationId!: string;
  @IsIn(DEPARTMENTS) department!: Department;
  @IsOptional() @Matches(PHONE) phone?: string | null;
  @IsOptional() @IsBoolean() enabled?: boolean;
  /** Weekly hours for the department, or null for "same as store hours". */
  @IsOptional() @IsObject() hours?: Record<string, unknown> | null;
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) source?: string;
  @IsOptional() @Matches(ISO_DATE) asOf?: string;
  /** "I checked this phone number against the source." */
  @IsOptional() @IsBoolean() verify?: boolean;
}

export class CreateHandoffRecipientDto {
  @IsString() @MinLength(1) @MaxLength(64) locationId!: string;
  @IsIn(HANDOFF_DEPARTMENTS) department!: HandoffDepartment;
  /** Write-only. Stored encrypted; never returned. */
  @IsEmail() @MaxLength(254) address!: string;
  @IsOptional() @IsString() @MaxLength(60) label?: string;
}

export class UpdateHandoffRecipientDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(60) label?: string;
}

export class VerifyHandoffRecipientDto {
  /** The address that was confirmed — must still be this recipient's address. */
  @IsEmail() @MaxLength(254) address!: string;
  @IsString() @MinLength(6) @MaxLength(500) evidence!: string;
}

export class ImportLegacyRecipientsDto {
  @IsString() @MinLength(1) @MaxLength(64) locationId!: string;
}

export class UpdateUserPermissionDto {
  @IsOptional() @IsIn(['ADMIN', 'MANAGER', 'STAFF']) role?:
    | 'ADMIN'
    | 'MANAGER'
    | 'STAFF';
  /** Location to bind the user to, or null for the whole dealership. */
  @IsOptional() @IsString() @MaxLength(64) locationId?: string | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class AiAgentDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  assistantDisplayName?: string;
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  welcomeMessage?: string;
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  escalationMessage?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @IsIn(['en', 'es'], { each: true })
  supportedLocales?: string[];
  @IsOptional() @IsBoolean() llmDisabled?: boolean;
  @IsOptional() @IsBoolean() verboseReplies?: boolean;
  @IsOptional() @IsBoolean() contextualRapport?: boolean;
  @IsOptional() @IsBoolean() multilingual?: boolean;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class IntegrationSettingsDto {
  /** Non-secret settings only. A key that looks like a credential is refused. */
  @IsObject() config!: Record<string, unknown>;
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class OnboardFeedDto {
  @Matches(/^[a-z0-9_]{2,40}\/(new|used)$/) sourceKey!: string;
  @Matches(/^[a-z0-9_]{2,80}$/) dealerId!: string;
  @Matches(/^\/[a-z0-9_]{2,40}\/(new|used)$/) remoteDir!: string;
  @IsIn(FEED_CONDITIONS) condition!: FeedCondition;
  @IsString() @MinLength(2) @MaxLength(120) displayName!: string;
}

export class OnboardDepartmentDto {
  @IsIn(DEPARTMENTS) department!: Department;
  @IsOptional() @Matches(PHONE) phone?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsBoolean() verify?: boolean;
}

/** Everything a new dealership needs, in one audited (and dry-runnable) call. */
export class OnboardClientDealershipDto {
  @ValidateNested()
  @Type(() => OnboardDealershipDto)
  dealership!: OnboardDealershipDto;
  @IsOptional()
  @ValidateNested()
  @Type(() => DealershipProfileDto)
  profile?: DealershipProfileDto;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => OnboardDepartmentDto)
  departments?: OnboardDepartmentDto[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => OnboardFeedDto)
  feeds?: OnboardFeedDto[];
  @IsOptional() @IsBoolean() dryRun?: boolean;
}

export class SeedDefaultsDto {
  @IsOptional() @IsBoolean() dryRun?: boolean;
}
