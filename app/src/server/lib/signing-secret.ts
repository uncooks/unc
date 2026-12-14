const PUBLISHED_SIGNING_DEFAULTS = new Set([
  "insecure-local-only-0000000000000000",
  "insecure-local-only-0000",
]);

/** Reject public deployment keys without including their values in diagnostics. */
export function requireSigningSecret(
  name: string,
  value: string | undefined,
  minimum: number,
): string {
  if (!value || value.length < minimum)
    throw new Error(`${name} must be set and at least ${minimum} characters`);
  if (process.env.NODE_ENV === "production" && PUBLISHED_SIGNING_DEFAULTS.has(value)) {
    throw new Error(
      `${name} must be generated for this deployment; published defaults are forbidden`,
    );
  }
  return value;
}
