import { createHash } from "node:crypto";
import type { RuntimeSignal } from "@/server/runtime/protocol";

/**
 * Receipt identity derived from the complete, parsed v6 signal payload.
 *
 * The serializer sorts object keys recursively so the digest is independent
 * of producer/object insertion order. Array order remains significant and
 * `undefined` object members are omitted, matching JSON object semantics.
 */
type CanonicalJsonValue =
  | null
  | boolean
  | string
  | number
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue | undefined };

function canonicalJson(value: CanonicalJsonValue): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("cannot hash non-finite runtime signal number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .filter((entry): entry is [string, CanonicalJsonValue] => entry[1] !== undefined)
      .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    return `{${entries
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`)
      .join(",")}}`;
  }
  throw new Error(`cannot hash runtime signal value of type ${typeof value}`);
}

export interface RuntimeSignalReceiptIdentity {
  signalType: RuntimeSignal["type"];
  payloadHash: string;
  streamEpoch: string | null;
  stateSequence: number | null;
  executionGeneration: number | null;
  spawnIncarnationId: string | null;
  turnEpoch: number | null;
}

export function runtimeSignalReceiptIdentity(signal: RuntimeSignal): RuntimeSignalReceiptIdentity {
  const fields = signal as RuntimeSignal & {
    streamEpoch?: string;
    stateSequence?: number;
    executionGeneration?: number;
    spawnIncarnationId?: string;
    turnEpoch?: number;
  };
  return {
    signalType: signal.type,
    payloadHash: createHash("sha256").update(canonicalJson(signal), "utf8").digest("hex"),
    streamEpoch: fields.streamEpoch ?? null,
    stateSequence: fields.stateSequence ?? null,
    executionGeneration: fields.executionGeneration ?? null,
    spawnIncarnationId: fields.spawnIncarnationId ?? null,
    turnEpoch: fields.turnEpoch ?? null,
  };
}
