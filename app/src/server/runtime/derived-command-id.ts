import { createHash } from "node:crypto";
import type { WireCommandId } from "@/server/runtime/command-id";

/** Crockford base32, upper case — the alphabet `ulid()` emits. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A ULID-shaped runtime command id derived from a seed.
 *
 * `wireCommandIdSchema` requires the base segment to be 26 Crockford
 * characters, so a descriptive literal cannot be a command id: a seed like
 * `result-publish:<taskId>:<headSha>` fails it twice over, once on the leading
 * word and again on the hyphens of a UUID task id. Every other
 * `sendRuntimeCommand` caller names its command after an entity that already
 * has a ULID; this exists for the ones that have no such entity to name.
 *
 * Derivation rather than `ulid()` is the whole point. The parameter is the
 * retry key — "Persisted id for a durable logical command. Retries must reuse
 * it" — so the same logical command has to produce the same id on every
 * attempt, and a fresh random id would defeat the deduplication it exists for.
 * Callers seed it with whatever identifies the command, and two commands that
 * must not share a receipt must not share a seed.
 */
export function derivedWireCommandId(seed: string): WireCommandId {
  const digest = createHash("sha256").update(seed).digest();
  let out = "";
  let value = 0;
  let bits = 0;
  for (const byte of digest) {
    value = ((value << 8) | byte) >>> 0;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      bits -= 5;
      out += CROCKFORD.charAt((value >>> bits) & 31);
    }
    value &= (1 << bits) - 1;
    if (out.length === 26) break;
  }
  // A canonical ULID spends its first character on the high bits of a 48-bit
  // timestamp, so it never exceeds `7`. Nothing reads a timestamp back out of
  // this id, but staying inside the real shape keeps it parseable by anything
  // that later tightens from the wire regex to `z.ulid()`.
  return `${CROCKFORD.charAt(CROCKFORD.indexOf(out.charAt(0)) & 7)}${out.slice(1)}` as WireCommandId;
}

/** The command id of the usage probe dispatched for one intent sequence. */
export function usageProbeCommandId(runtimeId: string, seq: number): WireCommandId {
  return derivedWireCommandId(`usage-probe:${runtimeId}:${String(seq)}`);
}
