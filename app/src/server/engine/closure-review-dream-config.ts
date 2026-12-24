function positiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  console.warn(
    `[closure-review-dream] ${name}=${raw} is not a positive integer, falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/** How long a closed task's coordinator teardown waits for its review dream. */
export const CLOSURE_REVIEW_DREAM_HOLD_MS = positiveEnvInt(
  "CLOSURE_REVIEW_DREAM_HOLD_MS",
  15 * 60 * 1000,
);
