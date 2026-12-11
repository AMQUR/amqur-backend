import { feedSourceByKey } from '../integrations/vauto/dial-difference-feed-map';
import type { FeedStore } from './field-verification';

/**
 * Source key → store(s). Reconciliation treats this as a given function: it only asks which
 * store(s) a key resolves to and never reads the map behind it. Swap this one adapter when the
 * map moves into the database.
 */
export type FeedStoreResolver = (feedSourceKey: string) => FeedStore[];

export const defaultFeedStoreResolver: FeedStoreResolver = (feedSourceKey) => {
  const source = feedSourceByKey(feedSourceKey);
  return source
    ? [{ tenantSlug: source.tenantSlug, locationSlug: source.locationSlug }]
    : [];
};
