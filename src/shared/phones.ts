// No phone number may reach our database, our logs or the portal. This is the only phone pattern.

// scripts/check-private-logs.ts sends the same pattern to PostgreSQL, so it uses only what both
// engines read alike: no \d, \p{..} or capture groups.
const DIGITS = '0-9\\u09E6-\\u09EF';
const ZERO = '[0\\u09E6]';
const ONE = '[1\\u09E7]';
const EIGHT = '[8\\u09EE]';
// The city hides three digits of its numbers: 01XXX-220871.
const DIGIT_OR_X = `[${DIGITS}Xx]`;
const GAP = '[\\s\\u00A0\\u2010-\\u2015\\u2212-]{0,3}';
const COUNTRY = `(?:\\+|${ZERO}{2})?${EIGHT}{2}`;
// Without this, "TX-0143816 2027-01-01" would lose its id and its year.
const NOT_IN_AN_ID = '(?<!(?:TX|BC|DW|NB|OH|SK)-)';

/** A Bangladeshi mobile number. Without a country code 01 must touch the next digit, or dates would match. */
export const PHONE_PATTERN =
  `(?<![${DIGITS}])${NOT_IN_AN_ID}` +
  `(?:${COUNTRY}${GAP}${ZERO}${GAP}${ONE}|${ZERO}${ONE})${DIGIT_OR_X}` +
  `(?:${GAP}${DIGIT_OR_X}){8}(?![${DIGITS}])`;

const PHONE = new RegExp(PHONE_PATTERN, 'g');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function cleanText(text: string, replacement: string): string {
  // By chance a UUID can hold the digits of a number, and a changed id would break what it points to.
  if (UUID.test(text)) return text;
  return text.replace(PHONE, () => replacement);
}

/** A deep copy without phone numbers, also in object keys. Dates and bytes stay as they are. */
export function withoutPhones<T>(value: T, replacement = '[phone removed]'): T {
  if (typeof value === 'string') return cleanText(value, replacement) as T;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((item) => withoutPhones(item, replacement)) as T;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [cleanText(key, replacement), withoutPhones(item, replacement)]),
  ) as T;
}
