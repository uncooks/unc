import { customType } from "drizzle-orm/pg-core";
import { isJsonObject, jsonValueSchema, type JsonObject, type JsonValue } from "@/lib/json-value";

export type LoopHistoryKind =
  | "candidates"
  | "decisionState"
  | "decisionActivation"
  | "outcome"
  | "principalAdmission"
  | "apiAuthority";

interface HistoryProof {
  original: JsonObject;
  fingerprint: string;
}
// A read projection is not authority. These proofs only retain the stored spelling
// when an unchanged witness is carried through a mutable state update.
const proofs = new WeakMap<JsonObject, HistoryProof>();

function fingerprint(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  if (!isJsonObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${fingerprint(value[key] ?? null)}`)
    .join(",")}}`;
}

function identity(value: JsonValue, oldKey: string, key: string): JsonValue {
  if (!isJsonObject(value)) return value;
  const oldPresent = Object.hasOwn(value, oldKey);
  const present = Object.hasOwn(value, key);
  if (present && value[key] !== null && typeof value[key] !== "string")
    throw new Error("invalid_loop_history_identity");
  if (!oldPresent) return value;
  const stored = value[oldKey];
  if (stored !== null && typeof stored !== "string")
    throw new Error("invalid_loop_history_identity");
  if (present && value[key] !== stored) throw new Error("conflicting_loop_history_identity");
  const projected = Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => name !== oldKey && name !== key)
      .concat([[key, stored ?? null]]),
  );
  proofs.set(projected, { original: value, fingerprint: fingerprint(projected) });
  return projected;
}

/** Only schema-owned identity paths are projected; provider/user JSON is opaque. */
export function decodeLoopHistory(value: JsonValue, kind: LoopHistoryKind): JsonValue {
  if (kind === "candidates") {
    if (!Array.isArray(value)) throw new Error("invalid_loop_history_candidates");
    return value.map((candidate) => identity(candidate, "templateId", "loopId"));
  }
  if (kind === "outcome" || kind === "apiAuthority") return identity(value, "templateId", "loopId");
  if (kind === "principalAdmission") return identity(value, "templateRevisionId", "loopRevisionId");
  if (!isJsonObject(value)) return value;
  if (kind === "decisionState")
    return Object.hasOwn(value, "outcome")
      ? { ...value, outcome: identity(value.outcome ?? null, "templateId", "loopId") }
      : { ...value };
  return Object.hasOwn(value, "selection")
    ? {
        ...value,
        selection: identity(value.selection ?? null, "newFromTemplateId", "newFromLoopId"),
      }
    : { ...value };
}

/**
 * Supply original evidence explicitly across a serialization/clone boundary.
 * State transitions within a read transaction carry the unchanged witness proof.
 */
export function encodeLoopHistory(value: JsonValue, original?: JsonValue): JsonValue {
  if (original !== undefined) return restoreExplicitEvidence(value, original);
  if (Array.isArray(value)) return value.map((item) => encodeLoopHistory(item));
  if (!isJsonObject(value)) return value;
  const proof = proofs.get(value);
  if (proof) {
    if (proof.fingerprint !== fingerprint(value)) throw new Error("loop_history_witness_mutated");
    return proof.original;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, encodeLoopHistory(item)]),
  );
}

// Explicit proof crosses clone/serialization boundaries. Only owned envelope
// paths are traversed; opaque nested provider/user payloads are never projected.
function restoreExplicitEvidence(value: JsonValue, original: JsonValue): JsonValue {
  if (Array.isArray(original)) {
    if (!Array.isArray(value)) throw new Error("loop_history_witness_mutated");
    const projections = original.map((item) => identity(item, "templateId", "loopId"));
    return value.map((item) => {
      const index = projections.findIndex(
        (projected) => fingerprint(projected) === fingerprint(item),
      );
      const stored = original[index];
      if (index < 0 || stored === undefined) throw new Error("loop_history_witness_mutated");
      return stored;
    });
  }
  if (!isJsonObject(original)) return encodeLoopHistory(value);
  if (!isJsonObject(value)) throw new Error("loop_history_witness_mutated");
  for (const [oldKey, key] of [
    ["templateId", "loopId"],
    ["templateRevisionId", "loopRevisionId"],
    ["newFromTemplateId", "newFromLoopId"],
  ]) {
    if (oldKey && key && (Object.hasOwn(original, oldKey) || Object.hasOwn(original, key))) {
      if (fingerprint(value) !== fingerprint(identity(original, oldKey, key)))
        throw new Error("loop_history_witness_mutated");
      return original;
    }
  }
  for (const key of ["outcome", "selection"]) {
    if (Object.hasOwn(original, key) && original[key] !== null) {
      if (!Object.hasOwn(value, key)) throw new Error("loop_history_witness_mutated");
      return {
        ...value,
        [key]: restoreExplicitEvidence(value[key] ?? null, original[key] ?? null),
      };
    }
  }
  return encodeLoopHistory(value);
}

/** Same SQL jsonb type, with private historical storage decoding. */
export function loopHistoryJsonb(kind: LoopHistoryKind) {
  return customType<{ data: JsonValue; driverData: JsonValue }>({
    dataType: () => "jsonb",
    fromDriver: (raw) =>
      decodeLoopHistory(
        jsonValueSchema.parse(typeof raw === "string" ? JSON.parse(raw) : raw),
        kind,
      ),
    toDriver: (value) => JSON.stringify(encodeLoopHistory(value)),
  });
}

/** Compare semantic witnesses independently of JSONB's object-key ordering. */
export function sameLoopHistory(left: JsonValue, right: JsonValue, kind: LoopHistoryKind): boolean {
  return fingerprint(decodeLoopHistory(left, kind)) === fingerprint(decodeLoopHistory(right, kind));
}

export function loopHistoryReason(reason: string): string {
  switch (reason) {
    case "no_pr_follow_up_template":
      return "no_pr_follow_up_loop";
    case "template_disabled":
      return "loop_disabled";
    case "template_unpublished":
      return "loop_unpublished";
    case "decision_template_changed":
      return "decision_loop_changed";
    case "no_template":
      return "no_loop";
    default:
      return reason;
  }
}

/** Private receipt identity lookup for preserved creation evidence. */
export function historicalLoopScope(scope: string): string | null {
  return scope.startsWith("loop:") ? `template:${scope.slice("loop:".length)}` : null;
}

export function isLoopCreationScope(scope: string, loopId: string): boolean {
  return scope === `loop:${loopId}` || scope === historicalLoopScope(`loop:${loopId}`);
}
