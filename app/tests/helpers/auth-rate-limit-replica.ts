/** One Better Auth replica in its own process (own module-level memory store). Runs under tsx. */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { z } from "zod";
import { authRateLimitOptions } from "@/server/auth/rate-limit-storage";
import type { ReplicaIo } from "@/server/replica/transport";

const BASE_URL = "http://localhost:3000";
const messageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("signIn"), id: z.string() }),
  z.object({
    type: z.literal("consumed"),
    id: z.string(),
    result: z.union([
      z.literal("full"),
      z.object({ allowed: z.boolean(), retryAfterMs: z.number() }),
    ]),
  }),
  z.object({ type: z.literal("consumeFailed"), id: z.string(), message: z.string() }),
  z.object({ type: z.literal("close") }),
]);

type Consumed = Awaited<ReturnType<ReplicaIo["consumeRateLimit"]>>;
const consumes = new Map<string, { resolve(value: Consumed): void; reject(e: Error): void }>();
const unsupported = () => Promise.reject(new Error("Not part of the auth rate-limit fixture"));
/** Forwards the shared counter to the parent, which owns one Redis model for both replicas. */
const parentIo: ReplicaIo = {
  start: unsupported,
  publish: unsupported,
  close: () => Promise.resolve(),
  compare: unsupported,
  registerCompletion: unsupported,
  time: unsupported,
  read: unsupported,
  readLease: unsupported,
  keys: unsupported,
  consumeRateLimit(key, windowMs, max, capacity) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      consumes.set(id, { resolve, reject });
      process.send?.({ type: "consume", id, key, windowMs, max, capacity });
    });
  },
};

const auth = betterAuth({
  baseURL: BASE_URL,
  secret: "auth-rate-limit-replica-secret-0123456789",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  emailAndPassword: { enabled: true },
  logger: { disabled: true },
  rateLimit: {
    ...authRateLimitOptions({ io: process.env.AUTH_REPLICA_MODE === "shared" ? parentIo : null }),
    enabled: true,
  },
});

process.on("message", (raw) => {
  const message = messageSchema.parse(raw);
  if (message.type === "close") process.exit(0);
  if (message.type === "consumed" || message.type === "consumeFailed") {
    const waiter = consumes.get(message.id);
    consumes.delete(message.id);
    if (message.type === "consumed") waiter?.resolve(message.result);
    else waiter?.reject(new Error(message.message));
    return;
  }
  void auth
    .handler(
      new Request(`${BASE_URL}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          "x-forwarded-for": "203.0.113.7",
        },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
      }),
    )
    .then((response) =>
      process.send?.({
        type: "response",
        id: message.id,
        status: response.status,
        retryAfter: response.headers.get("x-retry-after"),
      }),
    );
});
process.send?.({ type: "ready" });
