const CAPACITY = 20;
const REFILL_PER_MS = 60 / 60_000;
const MAX_BUCKETS = 10_000;
const buckets = new Map<string, { tokens: number; at: number }>();

/** Only known live endpoint ids reach this in-memory, per-process limiter. */
export function consumeWebhookToken(endpointId: string, nowMs = Date.now()): boolean {
  const previous = buckets.get(endpointId);
  const bucket = previous ?? { tokens: CAPACITY, at: nowMs };
  bucket.tokens = Math.min(
    CAPACITY,
    bucket.tokens + Math.max(0, nowMs - bucket.at) * REFILL_PER_MS,
  );
  bucket.at = nowMs;
  if (!previous && buckets.size >= MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  }
  buckets.set(endpointId, bucket);
  if (bucket.tokens < 1) return false;
  bucket.tokens--;
  return true;
}

export function resetWebhookRateLimitsForTests(): void {
  buckets.clear();
}
