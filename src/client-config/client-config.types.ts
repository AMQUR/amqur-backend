/** Typed shapes for database-driven client configuration (src/client-config). */

export const DEPARTMENTS = ['SALES', 'SERVICE', 'PARTS'] as const;
export type Department = (typeof DEPARTMENTS)[number];

export const HANDOFF_DEPARTMENTS = [...DEPARTMENTS, 'ALL'] as const;
export type HandoffDepartment = (typeof HANDOFF_DEPARTMENTS)[number];

export const FEED_PROVIDERS = ['VAUTO_SFTP'] as const;
export type FeedProvider = (typeof FEED_PROVIDERS)[number];

export const FEED_CONDITIONS = ['new', 'used'] as const;
export type FeedCondition = (typeof FEED_CONDITIONS)[number];

export const CLIENT_STATUSES = ['ONBOARDING', 'ACTIVE', 'SUSPENDED'] as const;
export type ClientStatus = (typeof CLIENT_STATUSES)[number];

export const DEALER_LINK_KEYS = [
  'home',
  'newInventory',
  'usedInventory',
  'certifiedInventory',
  'specials',
  'serviceDepartment',
  'scheduleService',
  'parts',
  'finance',
  'tradeValue',
  'contact',
  'directions',
] as const;

/** Provenance every customer-visible dealership fact carries. */
export type FactProvenance = {
  sourceRecordId: string;
  rooftopId: string;
  source: string;
  asOf: string;
  verified: boolean;
};

export type DealershipProfileSeed = FactProvenance & {
  tenantSlug: string;
  displayName: string;
  sideOfTown: string;
  brands: string[];
  address: string;
  websitePlatform: string;
  links: Record<string, string>;
  aliases: string[];
  sortOrder: number;
};

export type DepartmentSeed = FactProvenance & {
  tenantSlug: string;
  department: Department;
  phone: string;
  enabled: boolean;
};

export type FeedAssignmentSeed = {
  tenantSlug: string;
  locationSlug: string;
  provider: FeedProvider;
  sourceKey: string;
  dealerId: string;
  remoteDir: string;
  condition: FeedCondition;
  displayName: string;
};

export type ConfigChange = { field: string; before: unknown; after: unknown };

export type ConfigActor = { sub: string; role: string };
