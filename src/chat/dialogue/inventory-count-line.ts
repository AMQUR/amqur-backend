/**
 * Server-written inventory count line for the conversation lane, same idea as the payment
 * disclosure: the true numbers from the search are appended when the model's reply left them
 * out ("several", or only the new ones), identically in English and Spanish.
 */
export type ConditionCounts = { new: number; used: number; other: number };

export type InventoryCountSummary = {
  /** What was searched ("Gladiator"); null for a search with no make/model/body filter. */
  label: string | null;
  /** Exact number of customer-visible matches. */
  total: number;
  /** New / used (certified included) split of those matches; null when unknown. */
  counts: ConditionCounts | null;
};

const WORDS: Record<'en' | 'es', string[]> = {
  en: 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve'.split(
    '|',
  ),
  es: 'cero|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce'.split(
    '|',
  ),
};

/** "2 new, 3 used" / "2 nuevos, 3 usados". */
export function conditionSplit(lang: 'en' | 'es', c: ConditionCounts): string {
  return parts(lang, c).join(', ');
}

function parts(lang: 'en' | 'es', c: ConditionCounts): string[] {
  const es = lang === 'es';
  return [
    c.new ? `${c.new} ${es ? (c.new === 1 ? 'nuevo' : 'nuevos') : 'new'}` : '',
    c.used
      ? `${c.used} ${es ? (c.used === 1 ? 'usado' : 'usados') : 'used'}`
      : '',
    c.other ? `${c.other} ${es ? 'sin clasificar' : 'unclassified'}` : '',
  ].filter(Boolean);
}

/** "Listed now: 5 Gladiator — 2 new, 3 used." Null when nothing matched. */
export function inventoryCountLine(
  lang: 'en' | 'es',
  s: InventoryCountSummary,
): string | null {
  if (!(s.total > 0)) return null;
  const label = s.label ?? (lang === 'es' ? 'vehículos' : 'vehicles');
  const split = s.counts ? parts(lang, s.counts) : [];
  const head = lang === 'es' ? 'En el inventario actual' : 'Listed now';
  return `${head}: ${s.total} ${label}${split.length ? ` — ${split.join(', ')}` : ''}.`;
}

/** The count appears in the reply as a number of its own (not inside a price or year) or as a word. */
function states(reply: string, n: number, lang: 'en' | 'es'): boolean {
  if (new RegExp(`(?<![\\d$.,])${n}(?![\\d%]|[.,]\\d)`).test(reply))
    return true;
  const word = WORDS[lang][n];
  return (
    !!word &&
    new RegExp(
      `(?<![\\p{L}])${word}${lang === 'es' && n === 1 ? '[oa]?' : ''}(?![\\p{L}])`,
      'iu',
    ).test(reply)
  );
}

/** Appends the count line for each search whose true numbers the reply does not state. */
export function withInventoryCounts(
  reply: string,
  lang: 'en' | 'es',
  searches: InventoryCountSummary[],
): string {
  const lines: string[] = [];
  for (const s of searches.slice(0, 3)) {
    const line = inventoryCountLine(lang, s);
    if (!line || reply.includes(line) || lines.includes(line)) continue;
    const c = s.counts;
    const split = c ? [c.new, c.used, c.other].filter((n) => n > 0) : [];
    const needed = split.length > 1 ? [s.total, ...split] : [s.total];
    if (needed.every((n) => states(reply, n, lang))) continue;
    lines.push(line);
  }
  return lines.length ? `${reply.trimEnd()}\n\n${lines.join('\n')}` : reply;
}
