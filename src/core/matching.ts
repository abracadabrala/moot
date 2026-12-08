const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const ASCII_RUN = /[a-z0-9]+/g;

export interface TermMatch {
  /** Query units the room has. */
  matched: number;
  /** Query units after deduplication; 0 means the substring fallback ran. */
  total: number;
}

/**
 * A text becomes units: a CJK run of one character is that character, a longer
 * run contributes its overlapping two-character bigrams, and an ASCII run of
 * letters or digits is kept only when it has two or more characters.
 */
export function termUnits(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const units = new Set<string>();

  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = [...match[0]];
    if (run.length === 1) {
      units.add(run[0]);
      continue;
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      units.add(`${run[index]}${run[index + 1]}`);
    }
  }

  for (const match of normalized.matchAll(ASCII_RUN)) {
    if (match[0].length >= 2) units.add(match[0]);
  }

  return [...units];
}

/**
 * Scores `query` against the room text fields. A query without usable units
 * (for example only punctuation) falls back to the case-insensitive substring
 * test `list` used before term matching.
 */
export function matchTerms(query: string, fields: readonly string[]): TermMatch {
  const units = termUnits(query);
  if (units.length === 0) {
    const needle = query.toLowerCase();
    const found = fields.some((text) => text.toLowerCase().includes(needle));
    return { matched: found ? 1 : 0, total: 0 };
  }

  const haystack = new Set(termUnits(fields.join('\n')));
  const matched = units.filter((unit) => haystack.has(unit)).length;
  return { matched, total: units.length };
}

/**
 * A query of one or two units must appear in full; a longer query matches when
 * at least two units are shared and they cover at least 34 percent of it.
 */
export function isTermMatch(match: TermMatch): boolean {
  if (match.total === 0) return match.matched > 0;
  if (match.total <= 2) return match.matched === match.total;
  return match.matched >= 2 && match.matched / match.total >= 0.34;
}
