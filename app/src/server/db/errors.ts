/**
 * Postgres unique-violation (SQLSTATE 23505) — also surfaced by PGlite.
 * Caught wherever a unique-name constraint can fire so we can return a clean
 * MCP error message instead of leaking the raw driver error.
 * PGlite surfaces PG errors via a `cause` chain in some versions.
 */
export function isUniqueViolation(err: Error): boolean {
  const code = (err as Error & { code?: string }).code;
  if (code === "23505") return true;
  // PGlite surfaces PG errors via a `cause` chain in some versions.
  const cause = (err as Error & { cause?: { code?: string } }).cause;
  if (cause?.code === "23505") return true;
  return false;
}
