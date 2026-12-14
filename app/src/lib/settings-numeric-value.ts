/** Parse a numeric setting's text draft without treating partial or non-decimal text as a number. */
export function parseNumericSetting(raw: string): number {
  const value = raw.trim();
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN;
}
