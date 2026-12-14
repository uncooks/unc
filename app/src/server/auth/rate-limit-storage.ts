import { createHash } from "node:crypto";
import type { BetterAuthRateLimitOptions, BetterAuthRateLimitStorage } from "@better-auth/core";
import { replicaTransport } from "@/server/replica";
import type { ReplicaIo, ReplicaTransport } from "@/server/replica/transport";

const LOCAL_MAX_ENTRIES = 100_000;
/** Live shared buckets across the cluster, matching Better Auth's memory-store bound. */
export const AUTH_RATE_LIMIT_CAPACITY = 100_000;
const FALLBACK_WARNING_INTERVAL_MS = 60_000;

export interface RateLimitEntry {
  count: number;
  last: number;
}

/** Better Auth 1.7.7 memory-store decision; `next` is written only when allowed. */
export function decideRateLimit(
  entry: RateLimitEntry | undefined,
  windowMs: number,
  max: number,
  now: number,
): { allowed: true; next: RateLimitEntry } | { allowed: false; retryAfterMs: number } {
  if (!entry || now - entry.last >= windowMs)
    return { allowed: true, next: { count: 1, last: now } };
  if (entry.count >= max) return { allowed: false, retryAfterMs: entry.last + windowMs - now };
  return { allowed: true, next: { count: entry.count + 1, last: now } };
}

function retryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** Process-local limiter for Redis-unavailable periods; bounded like Better Auth's memory store. */
export function createLocalRateLimiter() {
  const entries = new Map<string, RateLimitEntry & { expiresAt: number }>();
  const prune = (now: number) => {
    for (const [key, entry] of entries) if (now >= entry.expiresAt) entries.delete(key);
    let overflow = entries.size - LOCAL_MAX_ENTRIES;
    for (const key of entries.keys()) {
      if (overflow-- <= 0) break;
      entries.delete(key);
    }
  };
  return (key: string, windowMs: number, max: number) => {
    const now = Date.now();
    prune(now);
    const current = entries.get(key);
    const decision = decideRateLimit(current, windowMs, max, now);
    if (!decision.allowed) return decision;
    entries.set(key, { ...decision.next, expiresAt: now + windowMs });
    return { allowed: true as const, retryAfterMs: 0 };
  };
}

/** Requested paths can carry tokens (`/reset-password/:token`); Redis sees only a digest. */
export function sharedRateLimitKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
}
type SharedRateLimiter = (key: string, windowMs: number, max: number) => Promise<RateLimitDecision>;

/**
 * Shared Redis counter for every replica. This replica's local limiter decides while Redis
 * refuses the operation or the cluster-wide bucket capacity is full, and always without Redis.
 */
export function createSharedRateLimiter(io: ReplicaIo | null): SharedRateLimiter {
  const local = createLocalRateLimiter();
  let warnedAt = -Infinity;
  const warn = (reason: string, error?: Error) => {
    const now = Date.now();
    if (now - warnedAt < FALLBACK_WARNING_INTERVAL_MS) return;
    warnedAt = now;
    console.warn(`[auth] shared rate limit ${reason}; using this replica's limiter`, error ?? "");
  };
  return async (key, windowMs, max) => {
    if (!io) return local(key, windowMs, max);
    try {
      const shared = await io.consumeRateLimit(
        sharedRateLimitKey(key),
        windowMs,
        max,
        AUTH_RATE_LIMIT_CAPACITY,
      );
      if (shared !== "full") return shared;
      warn("capacity reached");
    } catch (error) {
      warn("unavailable", error instanceof Error ? error : new Error(String(error)));
    }
    return local(key, windowMs, max);
  };
}

/** Better Auth's storage over the shared limiter. */
export function createAuthRateLimitStorage(io: ReplicaIo): BetterAuthRateLimitStorage {
  const consume = createSharedRateLimiter(io);
  return {
    async consume(key, rule) {
      const decision = await consume(key, rule.window * 1000, rule.max);
      return decision.allowed
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: retryAfterSeconds(decision.retryAfterMs) };
    },
  };
}

const global = globalThis as {
  __authRateLimitStorage?: WeakMap<ReplicaIo, BetterAuthRateLimitStorage>;
  __sharedRateLimiters?: WeakMap<ReplicaIo, SharedRateLimiter>;
  __localRateLimiter?: SharedRateLimiter;
};

/**
 * Rate limit for application endpoints outside Better Auth, with its semantics: shared through
 * Redis when present, per replica otherwise, and disabled under `E2E_DB` like Better Auth's.
 */
export async function consumeSharedRateLimit(
  key: string,
  windowMs: number,
  max: number,
  transport?: Pick<ReplicaTransport, "io">,
): Promise<RateLimitDecision> {
  if (process.env.E2E_DB) return { allowed: true, retryAfterMs: 0 };
  const io = (transport ?? replicaTransport()).io;
  if (!io) return (global.__localRateLimiter ??= createSharedRateLimiter(null))(key, windowMs, max);
  const limiters = (global.__sharedRateLimiters ??= new WeakMap());
  let limiter = limiters.get(io);
  if (!limiter) limiters.set(io, (limiter = createSharedRateLimiter(io)));
  return limiter(key, windowMs, max);
}

/** `E2E_DB` disables limits; Redis shares them; Redis-free keeps Better Auth's memory store. */
export function authRateLimitOptions(
  transport?: Pick<ReplicaTransport, "io">,
): BetterAuthRateLimitOptions | undefined {
  if (process.env.E2E_DB) return { enabled: false };
  const io = (transport ?? replicaTransport()).io;
  if (!io) return undefined;
  const storages = (global.__authRateLimitStorage ??= new WeakMap());
  let customStorage = storages.get(io);
  if (!customStorage) storages.set(io, (customStorage = createAuthRateLimitStorage(io)));
  return { customStorage };
}
