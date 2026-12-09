import { createHash } from "node:crypto";

type CanonicalJsonValue =
  | null
  | string
  | number
  | boolean
  | undefined
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

/**
 * JSON's own replacer traversal runs after `toJSON` (notably for `Date`).
 * Returning a sorted copy at every object node gives one deterministic
 * encoding while preserving JSON's array and scalar semantics. Object members
 * whose value is `undefined` are omitted, exactly like an absent member.
 */
function sortJsonObjectKeys(_key: string, value: CanonicalJsonValue): CanonicalJsonValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => entry[1] !== undefined)
      .sort((left, right) => left[0].localeCompare(right[0])),
  );
}

/** Lowercase SHA-256 hex over deterministically key-sorted JSON. */
export function hashTaskStatePayload<Payload>(payload: Payload, _shape?: Payload): string {
  const canonicalPayload: Payload = payload;
  const encoded = JSON.stringify(canonicalPayload, sortJsonObjectKeys);
  return createHash("sha256").update(encoded).digest("hex");
}
