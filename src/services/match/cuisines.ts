/**
 * Cuisine vocabulary for the match score.
 *
 * OSM's `cuisine` tag is free text, so the app needs a canonical vocabulary to
 * compare against and a small family table so "Italian" still gets partial
 * credit for a pizzeria that never tagged itself Italian.
 */

export interface CuisineOption {
  id: string;
  label: string;
}

/** Cuisines offered in the preference editor. Order is the display order. */
export const CUISINE_OPTIONS: CuisineOption[] = [
  { id: 'italian', label: 'Italian' },
  { id: 'pizza', label: 'Pizza' },
  { id: 'mexican', label: 'Mexican' },
  { id: 'japanese', label: 'Japanese' },
  { id: 'sushi', label: 'Sushi' },
  { id: 'ramen', label: 'Ramen' },
  { id: 'chinese', label: 'Chinese' },
  { id: 'dim_sum', label: 'Dim sum' },
  { id: 'thai', label: 'Thai' },
  { id: 'vietnamese', label: 'Vietnamese' },
  { id: 'korean', label: 'Korean' },
  { id: 'indian', label: 'Indian' },
  { id: 'pakistani', label: 'Pakistani' },
  { id: 'mediterranean', label: 'Mediterranean' },
  { id: 'middle_eastern', label: 'Middle Eastern' },
  { id: 'lebanese', label: 'Lebanese' },
  { id: 'turkish', label: 'Turkish' },
  { id: 'greek', label: 'Greek' },
  { id: 'french', label: 'French' },
  { id: 'spanish', label: 'Spanish' },
  { id: 'german', label: 'German' },
  { id: 'polish', label: 'Polish' },
  { id: 'american', label: 'American' },
  { id: 'burgers', label: 'Burgers' },
  { id: 'bbq', label: 'BBQ' },
  { id: 'steak_house', label: 'Steakhouse' },
  { id: 'seafood', label: 'Seafood' },
  { id: 'sandwich', label: 'Sandwiches' },
  { id: 'breakfast', label: 'Breakfast' },
  { id: 'brunch', label: 'Brunch' },
  { id: 'vegetarian', label: 'Vegetarian' },
  { id: 'vegan', label: 'Vegan' },
  { id: 'caribbean', label: 'Caribbean' },
  { id: 'latin_american', label: 'Latin American' },
  { id: 'peruvian', label: 'Peruvian' },
  { id: 'brazilian', label: 'Brazilian' },
  { id: 'ethiopian', label: 'Ethiopian' },
  { id: 'african', label: 'African' },
  { id: 'filipino', label: 'Filipino' },
  { id: 'indonesian', label: 'Indonesian' },
  { id: 'malaysian', label: 'Malaysian' },
  { id: 'hawaiian', label: 'Hawaiian' },
];

/** Drinks-oriented cuisines, used by the bar domain. */
export const BAR_CUISINE_OPTIONS: CuisineOption[] = [
  { id: 'cocktails', label: 'Cocktails' },
  { id: 'beer', label: 'Beer' },
  { id: 'wine', label: 'Wine' },
  { id: 'spirits', label: 'Spirits' },
  { id: 'sake', label: 'Sake' },
  { id: 'tapas', label: 'Tapas / small plates' },
  { id: 'pub_food', label: 'Pub food' },
];

/** Coffee-oriented cuisines, used by the cafe domain. */
export const CAFE_CUISINE_OPTIONS: CuisineOption[] = [
  { id: 'coffee_shop', label: 'Coffee' },
  { id: 'tea', label: 'Tea' },
  { id: 'bakery', label: 'Bakery' },
  { id: 'pastry', label: 'Pastries' },
  { id: 'breakfast', label: 'Breakfast' },
  { id: 'sandwich', label: 'Sandwiches' },
  { id: 'dessert', label: 'Dessert' },
  { id: 'ice_cream', label: 'Ice cream' },
];

/**
 * Place-side synonyms → canonical ids. A tag may expand to several ids, which
 * is how `italian_pizza` covers both Italian and pizza preferences.
 */
const CUISINE_ALIASES: Record<string, string[]> = {
  italian_pizza: ['italian', 'pizza'],
  pizza: ['pizza'],
  pasta: ['italian'],
  burger: ['burgers'],
  hamburger: ['burgers'],
  hamburgers: ['burgers'],
  sandwiches: ['sandwich'],
  sandwich: ['sandwich'],
  deli: ['sandwich'],
  coffee: ['coffee_shop'],
  coffee_shop: ['coffee_shop'],
  espresso: ['coffee_shop'],
  tea_house: ['tea'],
  patisserie: ['pastry', 'bakery'],
  fish_and_chips: ['seafood'],
  fish: ['seafood'],
  kebab: ['turkish', 'middle_eastern'],
  falafel: ['middle_eastern', 'lebanese'],
  shawarma: ['middle_eastern', 'lebanese'],
  tacos: ['mexican'],
  burrito: ['mexican'],
  burritos: ['mexican'],
  tex_mex: ['mexican'],
  dim_sum: ['dim_sum', 'chinese'],
  dumplings: ['chinese'],
  ramen: ['ramen', 'japanese'],
  sushi: ['sushi', 'japanese'],
  noodle: ['noodle'],
  noodles: ['noodle'],
  curry: ['indian'],
  balti: ['indian'],
  tapas: ['tapas', 'spanish'],
  pintxos: ['tapas', 'spanish'],
  pub: ['pub_food'],
  pub_food: ['pub_food'],
  steak: ['steak_house'],
  steakhouse: ['steak_house'],
  barbecue: ['bbq'],
  barbeque: ['bbq'],
  grill: ['bbq'],
  ice_cream: ['ice_cream'],
  gelato: ['ice_cream'],
  crepe: ['french'],
  brasserie: ['french'],
  bistro: ['french'],
  middle_eastern: ['middle_eastern'],
  asian: ['asian'],
  regional: ['regional'],
  local: ['local'],
  international: ['international'],
};

/**
 * Cuisine families. A selected cuisine gets half credit when the place serves
 * a sibling cuisine (a pizzeria for an Italian preference).
 */
const CUISINE_FAMILIES: Record<string, string[]> = {
  italian: ['italian', 'pizza'],
  japanese: ['japanese', 'sushi', 'ramen'],
  chinese: ['chinese', 'dim_sum'],
  mexican: ['mexican'],
  indian: ['indian', 'pakistani'],
  southeast_asian: ['thai', 'vietnamese', 'indonesian', 'malaysian', 'filipino'],
  middle_eastern: ['middle_eastern', 'lebanese', 'turkish', 'persian', 'israeli'],
  latin_american: ['latin_american', 'peruvian', 'brazilian', 'caribbean', 'cuban', 'colombian'],
  american: ['american', 'burgers', 'bbq', 'steak_house', 'sandwich', 'breakfast', 'brunch'],
  european: ['french', 'spanish', 'greek', 'german', 'polish', 'italian', 'portuguese'],
};

const FAMILY_BY_CUISINE: Record<string, string> = {};
for (const [family, members] of Object.entries(CUISINE_FAMILIES)) {
  // First family wins: `italian` also appears under the broader `european`
  // family, and the specific family is the useful one for partial credit.
  for (const member of members) {
    if (!FAMILY_BY_CUISINE[member]) FAMILY_BY_CUISINE[member] = family;
  }
}

/** Normalize one raw OSM cuisine token (`Italian-Pizza`, `Fish And Chips`). */
export function normalizeCuisineToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Expand a raw `cuisine` tag into canonical ids.
 *
 * Splits on `;` and `,` (both are used in the wild), normalizes each token, and
 * applies the alias table. Unknown tokens are kept as-is so a rare cuisine
 * still matches a user who selected the same rare string.
 */
export function parseCuisineTag(raw: string | undefined | null): string[] | null {
  if (!raw) return null;
  const tokens = raw.split(/[;,]/).map(normalizeCuisineToken).filter(Boolean);
  if (tokens.length === 0) return null;
  const expanded = new Set<string>();
  for (const token of tokens) {
    const aliases = CUISINE_ALIASES[token];
    if (aliases) {
      for (const alias of aliases) expanded.add(alias);
    } else {
      expanded.add(token);
    }
  }
  return [...expanded];
}

/**
 * Score a place's cuisines against the user's selected cuisines.
 *
 * Returns 1 for an exact overlap, 0.5 for a same-family overlap, 0 when the
 * place lists cuisines but none are wanted, and null when the place lists none.
 */
export function cuisineCompatibility(
  placeCuisines: string[] | null,
  wanted: string[],
): number | null {
  if (!placeCuisines || placeCuisines.length === 0) return null;
  if (wanted.length === 0) return null;
  const placeSet = new Set(placeCuisines);
  if (wanted.some((id) => placeSet.has(id))) return 1;
  const families = new Set(
    wanted.map((id) => FAMILY_BY_CUISINE[id]).filter((family): family is string => !!family),
  );
  if (families.size > 0) {
    const sharesFamily = placeCuisines.some((id) => {
      const family = FAMILY_BY_CUISINE[id];
      return !!family && families.has(family);
    });
    if (sharesFamily) return 0.5;
  }
  return 0;
}

/** Human label for a cuisine id (falls back to a title-cased id). */
export function cuisineLabel(id: string, options: CuisineOption[] = CUISINE_OPTIONS): string {
  const known = options.find((option) => option.id === id);
  if (known) return known.label;
  return id
    .split('_')
    .map((part) => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ');
}
