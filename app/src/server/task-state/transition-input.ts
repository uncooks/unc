import { z } from "zod";
import { outcomeMustAgreeWithClosure, taskStateBaseSchema } from "@/lib/task-state/state";
import { canonicalizeIdList } from "@/lib/task-state/sets";
import type { DbRetryOptions } from "@/server/db/retry";
import {
  decodeTaskEffectIntentsFromInert,
  type TaskEffectIntent,
} from "@/server/task-state/effects/intents";
import {
  canonicalTaskOwnerMutations,
  decodeTaskOwnerMutationsFromInert,
  decodeTaskOwnerMutationsFromWire,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
interface TaskStateTransitionPublication {
  taskId: string;
  eventId: string;
  transitionId: string;
  revision: number;
}

import {
  assertExactJsonBytes,
  assertSafeControlFunction,
  cloneInertInput,
  MAX_DECLARATIVE_JSON_BYTES,
  readOwnDataRecord,
  TaskStateInputSafetyError,
  type InertInputRecord,
  type InertInputValue,
  type RuntimeInputValue,
} from "@/server/task-state/inert-input";

const nonblankIdSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "expected nonblank id");
const INT32_MAX = 2_147_483_647;
const positiveInt32Schema = z.number().int().min(1).max(INT32_MAX);
const nonnegativeInt32Schema = z.number().int().min(0).max(INT32_MAX);

const canonicalEffectIndexesSchema = z.array(nonnegativeInt32Schema).superRefine((indexes, ctx) => {
  for (let index = 0; index < indexes.length; index += 1) {
    const value = indexes[index];
    if (index > 0 && value !== undefined && value <= (indexes[index - 1] ?? -1)) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: "runtime-input effect indexes must be strictly ascending and unique",
      });
    }
  }
});

export const taskStateProposalSchema = taskStateBaseSchema
  .omit({
    revision: true,
    transitionId: true,
    phaseChangedAt: true,
    finishedAt: true,
    pendingRuntimeInputEffectIds: true,
  })
  .extend({
    /** Revision of the complete predecessor snapshot from which this proposal was built. */
    baseRevision: positiveInt32Schema,
    cycle: positiveInt32Schema,
    /** Existing durable runtime-input effect ids retained by the proposal. */
    pendingRuntimeInputEffectIds: z.array(nonblankIdSchema).superRefine((ids, ctx) => {
      const canonical = canonicalizeIdList(ids);
      if (canonical.length !== ids.length || canonical.some((id, index) => id !== ids[index])) {
        ctx.addIssue({ code: "custom", message: "effect ids must be canonical" });
      }
    }),
    /** New runtime-input effects, named by index in the ordered effects list. */
    pendingRuntimeInputEffectIndexes: canonicalEffectIndexesSchema,
  })
  .strict()
  .superRefine(outcomeMustAgreeWithClosure);

export type TaskStateProposal = z.infer<typeof taskStateProposalSchema>;

/** Trusted producer shape; the kernel itself accepts only its canonical serialized form. */
export interface TaskStateProposalInput {
  proposedState: TaskStateProposal;
  ownerMutations?: readonly TaskOwnerMutation[];
  effects?: readonly TaskEffectIntent[];
}

export interface ProjectionMutationInput {
  ownerMutations?: readonly TaskOwnerMutation[];
  effects?: readonly TaskEffectIntent[];
}

declare const canonicalProjectionMutationInputBrand: unique symbol;
export type CanonicalProjectionMutationInput = string & {
  readonly [canonicalProjectionMutationInputBrand]: true;
};

export interface DecodedProjectionMutationInput {
  ownerMutations: readonly TaskOwnerMutation[];
  effects: readonly TaskEffectIntent[];
}

function canonicalProjectionMutationText(input: DecodedProjectionMutationInput): string {
  return JSON.stringify({
    ownerMutations: canonicalTaskOwnerMutations(input.ownerMutations),
    effects: input.effects,
  });
}

/** Trusted producer encoder for the bounded projection-mutation grammar. */
export function serializeProjectionMutationInput(
  input: ProjectionMutationInput,
): CanonicalProjectionMutationInput {
  const ownerMutations = decodeTaskOwnerMutationsFromInert(
    cloneInertInput(input.ownerMutations ?? [], "projection ownerMutations"),
  );
  const effects = decodeTaskEffectIntentsFromInert(
    cloneInertInput(input.effects ?? [], "projection effects"),
  );
  const text = canonicalProjectionMutationText({ ownerMutations, effects });
  if (new TextEncoder().encode(text).byteLength > MAX_DECLARATIVE_JSON_BYTES) {
    throw new TaskStateInputSafetyError("projection mutation input exceeds byte limit");
  }
  return text as CanonicalProjectionMutationInput;
}

/** Public decoder: parse only after the bounded canonical string checks. */
export function decodeProjectionMutationInputText(text: string): DecodedProjectionMutationInput {
  if (typeof text !== "string") throw new TypeError("projection mutation input must be a string");
  if (text.length > MAX_DECLARATIVE_JSON_BYTES) {
    throw new TaskStateInputSafetyError("projection mutation input exceeds byte limit");
  }
  if (new TextEncoder().encode(text).byteLength > MAX_DECLARATIVE_JSON_BYTES) {
    throw new TaskStateInputSafetyError("projection mutation input exceeds byte limit");
  }
  const parsed = JSON.parse(text) as RuntimeInputValue;
  const record = readOwnDataRecord(parsed, "projection mutation input", [
    "ownerMutations",
    "effects",
  ]);
  if (record.ownerMutations === undefined || record.effects === undefined) {
    throw new TypeError("projection mutation input requires ownerMutations and effects");
  }
  const inert = cloneInertInput(record, "projection mutation input");
  if (
    inert === null ||
    typeof inert !== "object" ||
    Array.isArray(inert) ||
    inert instanceof Date
  ) {
    throw new TypeError("projection mutation input must be an object");
  }
  const ownerMutations = decodeTaskOwnerMutationsFromWire(inert.ownerMutations ?? null);
  const effects = decodeTaskEffectIntentsFromInert(inert.effects ?? null);
  const decoded = deepFreeze({ ownerMutations, effects });
  if (canonicalProjectionMutationText(decoded) !== text) {
    throw new TypeError("projection mutation input must use canonical serialization");
  }
  return decoded;
}

declare const canonicalTaskStateProposalBrand: unique symbol;
export type CanonicalTaskStateProposal = string & {
  readonly [canonicalTaskStateProposalBrand]: true;
};

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

function decodeTaskStateProposalFromInert(value: InertInputValue): TaskStateProposal {
  return deepFreeze(taskStateProposalSchema.parse(value));
}

export interface DecodedTransitionDataOptions {
  proposedState: TaskStateProposal;
  ownerMutations: readonly TaskOwnerMutation[];
  effects: readonly TaskEffectIntent[];
}

const INNER_KEYS: readonly string[] = ["proposedState", "ownerMutations", "effects"];
const CONTROL_KEYS: readonly string[] = ["retry", "publish"];

function strictOptionsRecord(
  value: RuntimeInputValue,
  keys: readonly string[],
  path: string,
): Record<string, RuntimeInputValue> {
  return readOwnDataRecord(value, path, keys);
}

function assertEffectIndexes(
  proposedState: TaskStateProposal,
  effects: readonly TaskEffectIntent[],
): void {
  for (const index of proposedState.pendingRuntimeInputEffectIndexes) {
    const effect = effects[index];
    if (effect === undefined)
      throw new TypeError(`runtime-input effect index ${String(index)} is out of range`);
    if (effect.kind !== "runtime_input") {
      throw new TypeError(`effect index ${String(index)} does not name a runtime_input effect`);
    }
  }
}

function freezeDecodedData(
  proposedState: TaskStateProposal,
  ownerMutations: readonly TaskOwnerMutation[],
  effects: readonly TaskEffectIntent[],
): DecodedTransitionDataOptions {
  assertEffectIndexes(proposedState, effects);
  return deepFreeze({ proposedState, ownerMutations, effects });
}

/** Object traversal exists only for the explicitly trusted producer helper below. */
function decodeTrustedDataRecord(
  record: Record<string, RuntimeInputValue>,
): DecodedTransitionDataOptions {
  if (!("proposedState" in record)) throw new TypeError("proposedState is required");
  const rawEnvelope = {
    proposedState: record.proposedState,
    ownerMutations: Object.hasOwn(record, "ownerMutations") ? record.ownerMutations : [],
    effects: Object.hasOwn(record, "effects") ? record.effects : [],
  };
  const inertEnvelope = cloneInertInput(rawEnvelope, "task-state declarative input");
  if (
    inertEnvelope === null ||
    typeof inertEnvelope !== "object" ||
    Array.isArray(inertEnvelope) ||
    inertEnvelope instanceof Date
  ) {
    throw new TypeError("task-state declarative input must be an object");
  }
  const inertProposedState = inertEnvelope.proposedState;
  const inertOwnerMutations = inertEnvelope.ownerMutations;
  const inertEffects = inertEnvelope.effects;
  if (
    inertProposedState === undefined ||
    inertOwnerMutations === undefined ||
    inertEffects === undefined
  ) {
    throw new TypeError("task-state declarative input is incomplete");
  }
  const proposedState = decodeTaskStateProposalFromInert(inertProposedState);
  const effects = decodeTaskEffectIntentsFromInert(inertEffects);
  const decoded = freezeDecodedData(
    proposedState,
    decodeTaskOwnerMutationsFromInert(inertOwnerMutations),
    effects,
  );
  assertExactJsonBytes(decoded, "task-state declarative input");
  return decoded;
}

type CanonicalJsonValue =
  | null
  | string
  | number
  | boolean
  | undefined
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

function sortCanonicalJsonKeys(_key: string, value: CanonicalJsonValue): CanonicalJsonValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => entry[1] !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

function canonicalProposalText(decoded: DecodedTransitionDataOptions): string {
  return JSON.stringify(
    {
      effects: decoded.effects,
      ownerMutations: canonicalTaskOwnerMutations(decoded.ownerMutations),
      proposedState: decoded.proposedState,
    },
    sortCanonicalJsonKeys,
  );
}

function inertEnvelopeRecord(value: InertInputValue): InertInputRecord {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date
  ) {
    throw new TypeError("task-state serialized proposal must contain an object");
  }
  const keys = Object.keys(value);
  const unknown = keys.find((key) => !INNER_KEYS.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`unrecognized task-state serialized proposal key: ${unknown}`);
  }
  if (keys.length !== INNER_KEYS.length || INNER_KEYS.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError("task-state serialized proposal must contain exactly three envelope keys");
  }
  return value;
}

/** Decode the only declarative representation accepted by the transition kernel. */
export function decodeTaskStateProposalText(
  value: RuntimeInputValue,
): DecodedTransitionDataOptions {
  if (typeof value !== "string") {
    throw new TaskStateInputSafetyError("task-state proposal must be canonical serialized text");
  }
  if (value.length > MAX_DECLARATIVE_JSON_BYTES) {
    throw new TaskStateInputSafetyError(
      `task-state proposal exceeds the ${String(MAX_DECLARATIVE_JSON_BYTES)} serialized UTF-8 byte limit`,
    );
  }
  if (Buffer.byteLength(value, "utf8") > MAX_DECLARATIVE_JSON_BYTES) {
    throw new TaskStateInputSafetyError(
      `task-state proposal exceeds the ${String(MAX_DECLARATIVE_JSON_BYTES)} serialized UTF-8 byte limit`,
    );
  }

  let parsed: RuntimeInputValue;
  try {
    parsed = JSON.parse(value) as RuntimeInputValue;
  } catch {
    throw new TaskStateInputSafetyError("task-state proposal must be valid canonical JSON");
  }
  const envelope = inertEnvelopeRecord(cloneInertInput(parsed, "task-state serialized proposal"));
  const inertProposedState = envelope.proposedState;
  const inertOwnerMutations = envelope.ownerMutations;
  const inertEffects = envelope.effects;
  if (
    inertProposedState === undefined ||
    inertOwnerMutations === undefined ||
    inertEffects === undefined
  ) {
    throw new TypeError("task-state serialized proposal is incomplete");
  }
  const proposedState = decodeTaskStateProposalFromInert(inertProposedState);
  const effects = decodeTaskEffectIntentsFromInert(inertEffects);
  const decoded = freezeDecodedData(
    proposedState,
    decodeTaskOwnerMutationsFromWire(inertOwnerMutations),
    effects,
  );
  if (canonicalProposalText(decoded) !== value) {
    throw new TaskStateInputSafetyError("task-state proposal must use exact canonical JSON");
  }
  return decoded;
}

/** Validate/detach trusted typed data, serialize it, then re-enter the public text decoder. */
export function serializeTaskStateProposal(
  value: TaskStateProposalInput,
): CanonicalTaskStateProposal {
  const record = strictOptionsRecord(value, INNER_KEYS, "trusted task-state proposal input");
  const serialized = canonicalProposalText(decodeTrustedDataRecord(record));
  decodeTaskStateProposalText(serialized);
  return serialized as CanonicalTaskStateProposal;
}

export interface DecodedRunTransitionControls {
  retry?: DbRetryOptions;
  publish?: (publication: TaskStateTransitionPublication) => void | Promise<void>;
}

function decodeRetryOptions(value: RuntimeInputValue): DbRetryOptions {
  const record = strictOptionsRecord(
    value,
    ["maxRetries", "baseDelayMs", "budgetMs", "maxDelayMs", "sleep", "random", "now"],
    "task-state retry controls",
  );
  if (
    record.maxRetries !== undefined &&
    (!Number.isSafeInteger(record.maxRetries) || (record.maxRetries as number) < 0)
  ) {
    throw new TypeError("retry.maxRetries must be a nonnegative safe integer");
  }
  if (
    record.baseDelayMs !== undefined &&
    (typeof record.baseDelayMs !== "number" ||
      !Number.isFinite(record.baseDelayMs) ||
      record.baseDelayMs < 0)
  ) {
    throw new TypeError("retry.baseDelayMs must be a nonnegative finite number");
  }
  for (const key of ["budgetMs", "maxDelayMs"] as const) {
    const value = record[key];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    ) {
      throw new TypeError(`retry.${key} must be a nonnegative finite number`);
    }
  }
  if (record.sleep !== undefined && typeof record.sleep !== "function") {
    throw new TypeError("retry.sleep must be a function");
  }
  if (record.sleep !== undefined) assertSafeControlFunction(record.sleep, "retry.sleep");
  if (record.random !== undefined && typeof record.random !== "function") {
    throw new TypeError("retry.random must be a function");
  }
  if (record.random !== undefined) assertSafeControlFunction(record.random, "retry.random");
  if (record.now !== undefined && typeof record.now !== "function") {
    throw new TypeError("retry.now must be a function");
  }
  if (record.now !== undefined) assertSafeControlFunction(record.now, "retry.now");
  return {
    ...(typeof record.maxRetries === "number" ? { maxRetries: record.maxRetries } : {}),
    ...(typeof record.baseDelayMs === "number" ? { baseDelayMs: record.baseDelayMs } : {}),
    ...(typeof record.budgetMs === "number" ? { budgetMs: record.budgetMs } : {}),
    ...(typeof record.maxDelayMs === "number" ? { maxDelayMs: record.maxDelayMs } : {}),
    ...(typeof record.sleep === "function"
      ? { sleep: record.sleep as DbRetryOptions["sleep"] }
      : {}),
    ...(typeof record.random === "function"
      ? { random: record.random as DbRetryOptions["random"] }
      : {}),
    ...(typeof record.now === "function" ? { now: record.now as DbRetryOptions["now"] } : {}),
  };
}

export function decodeRunTransitionControls(
  value: RuntimeInputValue,
): DecodedRunTransitionControls {
  const record = strictOptionsRecord(value, CONTROL_KEYS, "task-state transition controls");
  if (record.publish !== undefined && typeof record.publish !== "function") {
    throw new TypeError("publish must be a function");
  }
  if (record.publish !== undefined) assertSafeControlFunction(record.publish, "publish");
  return deepFreeze({
    ...(record.retry === undefined ? {} : { retry: decodeRetryOptions(record.retry) }),
    ...(record.publish === undefined
      ? {}
      : { publish: record.publish as DecodedRunTransitionControls["publish"] }),
  });
}
