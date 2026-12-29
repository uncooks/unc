import { z } from "zod";
import { outcomeMustAgreeWithClosure, taskStateBaseSchema } from "@/lib/task-state/state";
import { canonicalizeIdList } from "@/lib/task-state/sets";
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
import {
  cloneInertInput,
  MAX_DECLARATIVE_JSON_BYTES,
  readOwnDataRecord,
  TaskStateInputSafetyError,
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

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}
