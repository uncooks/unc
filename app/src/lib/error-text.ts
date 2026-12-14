/* eslint-disable @typescript-eslint/no-restricted-types -- caught values are narrowed here. */

/** Render a thrown value that is not an `Error`, so its content is not lost. */
function thrownValueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return value.toString();
  try {
    return JSON.stringify(value);
  } catch {
    return `unserializable ${typeof value}`;
  }
}

/** The message of an `Error`, or the rendered thrown value otherwise. */
export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : thrownValueText(error);
}

/**
 * User-facing text for a caught failure. An `Error` shows its message, through
 * `map` when the surface translates codes to copy. Any other thrown value is
 * appended to `fallback`, so the toast still says what was thrown.
 */
export function errorText(
  error: unknown,
  fallback: string,
  map?: (message: string) => string,
): string {
  if (error instanceof Error) return map ? map(error.message) : error.message;
  return `${fallback}: ${thrownValueText(error)}`;
}
