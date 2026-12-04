/**
 * Client-side objectionable-content filter for user-generated text.
 *
 * App Store Review Guideline 1.2 requires apps with user-generated content to
 * filter objectionable material. Reviews, shared-list names and saved-place
 * notes are all free text that other people can read, so every surface that
 * renders them goes through this filter.
 *
 * This is intentionally conservative and small: it catches the obvious cases
 * (slurs, explicit sexual terms, direct harassment) with a normalised match so
 * trivial obfuscation (`sh1t`, `fuuuck`, `a$$hole`) does not slip through. It
 * is a first line of defence, not a moderation system — reported content still
 * goes to Mangrove for human review.
 */

export type FilterCategory = 'hate' | 'sexual' | 'harassment' | 'profanity';

/**
 * Starter denylist. Grouped by category so the UI can explain why a string was
 * rejected without echoing the matched term.
 */
const BLOCKED_TERMS: Readonly<Record<FilterCategory, readonly string[]>> = {
  hate: ['chink', 'faggot', 'kike', 'nigga', 'nigger', 'retard', 'spic', 'tranny', 'wetback'],
  sexual: [
    'blowjob',
    'cumshot',
    'dickpic',
    'handjob',
    'jizz',
    'nudes',
    'onlyfans',
    'porn',
    'porno',
    'sexcam',
  ],
  harassment: ['kill yourself', 'kys'],
  profanity: [
    'asshole',
    'bastard',
    'bullshit',
    'cunt',
    'dickhead',
    'fuck',
    'fucking',
    'prick',
    'shit',
    'twat',
    'wanker',
  ],
};

/** No term is shorter than this, so single-letter obfuscation cannot match. */
const MIN_TERM_LENGTH = 3;

const LEET_SUBSTITUTIONS: Readonly<Record<string, string>> = {
  '@': 'a',
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  $: 's',
  '|': 'l',
};

/**
 * Lowercase, strip accents and punctuation, undo common leetspeak and collapse
 * long character runs, so `N1GG3R`, `fuuuck` and `a$$hole` normalise to the
 * plain words the denylist contains.
 */
export function normalizeForFilter(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split('')
    .map((char) => LEET_SUBSTITUTIONS[char] ?? char)
    .join('')
    .replace(/(.)\1{2,}/g, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Terms from the denylist that appear in `text` (already normalised labels). */
export function findObjectionableTerms(text: string): string[] {
  const normalized = normalizeForFilter(text);
  if (!normalized) return [];

  const padded = ` ${normalized} `;
  const hits: string[] = [];
  for (const terms of Object.values(BLOCKED_TERMS)) {
    for (const term of terms) {
      if (term.length < MIN_TERM_LENGTH) continue;
      const pattern = term.includes(' ') ? term : ` ${term} `;
      if (padded.includes(pattern) && !hits.includes(term)) hits.push(term);
    }
  }
  return hits;
}

export function containsObjectionableLanguage(text: string): boolean {
  return findObjectionableTerms(text).length > 0;
}

/** Copy shown in place of a review whose text the filter flagged. */
export const MASKED_CONTENT_PLACEHOLDER = 'This review was hidden by the community content filter.';
