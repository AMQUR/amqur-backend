import {
  PLATFORM_FEATURE_DEFAULTS,
  RESERVED_FLAGS,
} from '../feature-flags/feature-flags.service';

/** Facts about a dealership that decide whether a flag may be switched on. */
export type FlagFacts = {
  productionTier: boolean;
  /** Effective flags AFTER the requested patch is applied (so a patch can satisfy itself). */
  effective: Record<string, boolean>;
  hasInventorySource: boolean;
  hasLiveTekion: boolean;
  hasLiveTwilio: boolean;
  hasVerifiedLeadRoute: boolean;
  hasPublishedKnowledge: boolean;
  inDealerGroup: boolean;
  isGroupSite: boolean;
};

export type FlagCheck = { ok: true } | { ok: false; reason: string };

const no = (reason: string): FlagCheck => ({ ok: false, reason });
const YES: FlagCheck = { ok: true };

/** Human-readable prerequisite per flag, shown next to the switch in the Command Center. */
export const FLAG_PREREQUISITES: Record<string, string> = {
  inventory:
    'An inventory source: an enabled feed assignment, a feed URL, a live vAuto connection or vehicles on file.',
  payments: 'inventory and financeCalculator must both be on.',
  vehicleCompare: 'inventory must be on.',
  tekionIntegration: 'An enabled, live-ready Tekion connection.',
  sms: 'An enabled, live-ready Twilio connection.',
  adfLeadDelivery: 'At least one enabled, verified lead delivery route.',
  knowledge: 'At least one published knowledge document.',
  groupSiteShopping: 'This dealership must be the group site of its client.',
  groupHandoffQueue: 'This dealership must be the group site of its client.',
  groupInventoryListed:
    'The dealership must belong to a client (dealer group) and have inventory on.',
  crmWorkforceRealImports: 'crmWorkforce must be on.',
  sandboxScheduler: 'Never available in the production tier.',
};

export const isKnownFlag = (flag: string): boolean =>
  Object.prototype.hasOwnProperty.call(PLATFORM_FEATURE_DEFAULTS, flag);

/**
 * May `flag` be switched ON for this dealership? Switching a flag OFF is always allowed.
 * Mirrors what the runtime would force off anyway (FeatureFlagsService / CapabilityService),
 * so staff are told why instead of seeing a switch that silently does nothing.
 */
export function checkFlagPrerequisites(flag: string, f: FlagFacts): FlagCheck {
  if (!isKnownFlag(flag)) return no(`Unknown feature flag '${flag}'.`);
  if (RESERVED_FLAGS[flag])
    return no(
      `'${flag}' is reserved and cannot be enabled yet (${RESERVED_FLAGS[flag]}).`,
    );
  const on = (k: string) => f.effective[k] === true;
  switch (flag) {
    case 'sandboxScheduler':
      return f.productionTier
        ? no('The sandbox scheduler can never be enabled in production.')
        : YES;
    case 'tekionIntegration':
      return f.hasLiveTekion
        ? YES
        : no(
            'Tekion integration needs an enabled, live-ready Tekion connection first.',
          );
    case 'inventory':
      return f.hasInventorySource
        ? YES
        : no(
            'Inventory needs a source first: assign an inventory feed, or connect a feed, for this dealership.',
          );
    case 'payments':
      return on('inventory') && on('financeCalculator')
        ? YES
        : no('Payments needs inventory and financeCalculator switched on.');
    case 'vehicleCompare':
      return on('inventory')
        ? YES
        : no('Vehicle compare needs inventory switched on.');
    case 'sms':
      return f.hasLiveTwilio
        ? YES
        : no('SMS needs an enabled, live-ready Twilio connection first.');
    case 'adfLeadDelivery':
      return f.hasVerifiedLeadRoute
        ? YES
        : no(
            'ADF lead delivery needs at least one enabled, verified lead route first.',
          );
    case 'knowledge':
      return f.hasPublishedKnowledge
        ? YES
        : no(
            'Knowledge needs at least one published knowledge document first.',
          );
    case 'groupSiteShopping':
    case 'groupHandoffQueue':
      return f.isGroupSite
        ? YES
        : no(
            `'${flag}' only applies to the dealership that is its client's group site.`,
          );
    case 'groupInventoryListed':
      return f.inDealerGroup && on('inventory')
        ? YES
        : no(
            'Group inventory listing needs the dealership to belong to a client and have inventory on.',
          );
    case 'crmWorkforceRealImports':
      return on('crmWorkforce')
        ? YES
        : no('Real CRM imports need crmWorkforce switched on.');
    default:
      return YES;
  }
}
