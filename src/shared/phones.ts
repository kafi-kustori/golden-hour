// One phone pattern for JavaScript and PostgreSQL (advanced regular expressions): it uses only
// character classes, non-capturing groups, lookarounds and \s, which both engines read the same,
// because the private-logs check sends the same source to the database as a query parameter.

const DIGIT = '0-9\\u09E6-\\u09EF';
const ZERO = '[0\\u09E6]';
const ONE = '[1\\u09E7]';
const EIGHT = '[8\\u09EE]';
const THIRD = `[${DIGIT}Xx]`;
const GAP = '[\\s\\u00A0\\u2010-\\u2015\\u2212-]{0,3}';

export const PHONE_PATTERN =
  `(?<![${DIGIT}])` +
  `(?:(?:\\+${EIGHT}{2}|${ZERO}{2}${EIGHT}{2}|${EIGHT}{2})${GAP}${ZERO}${GAP}${ONE}|${ZERO}${ONE})` +
  `${THIRD}` +
  `(?:${GAP}${THIRD}){8}` +
  `(?![${DIGIT}])`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanString(text: string, replacement: string): string {
  if (UUID.test(text)) return text;
  return text.replace(new RegExp(PHONE_PATTERN, 'g'), () => replacement);
}

export function withoutPhones<T>(value: T, replacement = '[phone removed]'): T {
  if (typeof value === 'string') return cleanString(value, replacement) as T;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((item) => withoutPhones(item, replacement)) as T;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      withoutPhones(key, replacement),
      withoutPhones(item, replacement),
    ]),
  ) as T;
}
