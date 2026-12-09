function positiveEnvMilliseconds(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  console.warn(
    `[dormancy] ${name}=${raw} is not a positive integer — falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/** Shared quiet-period policy used by both candidate discovery and the locked guard. */
export const DORMANCY_IDLE_TTL_MS = positiveEnvMilliseconds("DORMANCY_IDLE_TTL_MS", 10 * 60 * 1000);
