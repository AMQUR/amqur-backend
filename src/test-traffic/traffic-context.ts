import { AsyncLocalStorage } from 'async_hooks';

/**
 * Per-turn test-traffic scope (docs/TEST_TRAFFIC.md).
 *
 * `requested` is what a VALID test-run token asked for at the chat entry point; it only takes
 * effect when the turn CREATES a conversation. `synthetic` is the truth of the conversation the
 * turn is working on (set when the conversation row is loaded or created) and is what every row
 * written during the turn is stamped with. Outside a turn there is no scope and nothing is
 * stamped — worker-side rows derive the flag from their parent row instead.
 */
export type SyntheticMark = { testRunId: string | null };

export type TrafficScope = {
  requested: SyntheticMark | null;
  synthetic: SyntheticMark | null;
};

const storage = new AsyncLocalStorage<TrafficScope>();

/** Run `fn` inside a traffic scope. Reuses the caller's scope when one already exists. */
export function withTrafficScope<T>(
  fn: () => T,
  requested: SyntheticMark | null = null,
): T {
  const existing = storage.getStore();
  if (existing) {
    if (requested && !existing.requested) existing.requested = requested;
    return fn();
  }
  return storage.run({ requested, synthetic: null }, fn);
}

export function currentTrafficScope(): TrafficScope | undefined {
  return storage.getStore();
}

/** The mark a NEW conversation should be created with (valid token on this turn), if any. */
export function requestedSyntheticMark(): SyntheticMark | null {
  return storage.getStore()?.requested ?? null;
}

/** Record the loaded conversation's truth for the rest of the turn. */
export function setTurnSynthetic(mark: SyntheticMark | null): void {
  const scope = storage.getStore();
  if (scope) scope.synthetic = mark;
}

/** Columns to spread into a `create` for a row written during the turn. */
export function syntheticStamp(): { isSynthetic?: true; testRunId?: string } {
  const mark = storage.getStore()?.synthetic;
  if (!mark) return {};
  return {
    isSynthetic: true,
    ...(mark.testRunId ? { testRunId: mark.testRunId } : {}),
  };
}

export function turnIsSynthetic(): boolean {
  return !!storage.getStore()?.synthetic;
}
