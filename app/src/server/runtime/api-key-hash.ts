import { createHmac, timingSafeEqual } from "node:crypto";
import { serverEnv } from "@/env/server";

/** Runtime API keys are high-entropy tokens hashed with a server-side HMAC pepper. */
function hmacHex(apiKey: string): string {
  return createHmac("sha256", serverEnv().BETTER_AUTH_SECRET).update(apiKey).digest("hex");
}

/** Hash a runtime API key for storage in `runtimes.api_key_hash`. */
export function hashApiKey(apiKey: string): string {
  return hmacHex(apiKey);
}

/** Verify a presented runtime API key against its stored HMAC-SHA256 hash. */
export function verifyApiKey(storedHash: string, apiKey: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(storedHash)) return Promise.resolve(false);
  const expected = hmacHex(apiKey);
  return Promise.resolve(
    timingSafeEqual(Buffer.from(storedHash, "hex"), Buffer.from(expected, "hex")),
  );
}
