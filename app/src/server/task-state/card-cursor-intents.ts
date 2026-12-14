import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { PreparedTaskEntityStage, TaskEntityMutationInstall } from "./entity-mutation";
import type { Tx } from "./tx";
import type { CardCursorRecordOptions, CardCursorTarget } from "./card-cursor";

const cursorBrand: unique symbol = Symbol("card cursor ref");

/** A transaction-local fence. Read it only after the owning root transaction resolves. */
export interface CursorRef {
  readonly [cursorBrand]: true;
  readonly state: "pending" | "bound" | "dropped" | "discarded";
  readonly value: number | null;
}

export type CardCursorIntent =
  | ({
      kind: "upsert" | "delete";
      ref: CursorRef;
      options: CardCursorRecordOptions;
      /** Suppress identifiable tombstones and advance the atomic resync floor. */
      privateDelete?: boolean;
    } & CardCursorTarget)
  | { kind: "floor"; projectId: string; floor: number };

interface CursorBinding {
  ref: CursorRef;
  bind: (value: number | null) => void;
}

export interface CardCursorCollection {
  ownerEpochs: Map<string, number>;
  ownerCards: Map<string, CursorRef>;
  entityStages: Map<string, PreparedTaskEntityStage>;
  entityInstalls: Map<CursorRef, TaskEntityMutationInstall>;
  intents: CardCursorIntent[];
  bindings: CursorBinding[];
  checks: ((tx: Tx) => Promise<void>)[];
  phase: "collecting" | "checking" | "binding" | "sealed";
}

interface CursorState {
  state: CursorRef["state"];
  value: number | null;
}

// Shared symbol keys preserve transaction identity across server bundle copies.
const collectionKey = Symbol.for("unc.card-cursor.collection");
const cursorStateKey = Symbol.for("unc.card-cursor.state");
function collectionFor(tx: object): CardCursorCollection | undefined {
  return Reflect.get(tx, collectionKey) as CardCursorCollection | undefined;
}
function stateFor(ref: CursorRef): CursorState | undefined {
  return Reflect.get(ref, cursorStateKey) as CursorState | undefined;
}

export function createCardCursorCollection(): CardCursorCollection {
  return {
    ownerEpochs: new Map(),
    ownerCards: new Map(),
    entityStages: new Map(),
    entityInstalls: new Map(),
    intents: [],
    bindings: [],
    checks: [],
    phase: "collecting",
  };
}

export function attachCardCursorCollection(tx: object, collection: CardCursorCollection): void {
  Reflect.set(tx, collectionKey, collection);
}

export function detachCardCursorCollection(tx: object): void {
  Reflect.deleteProperty(tx, collectionKey);
}

export function assertCardRegistrationOpen(tx: object): void {
  const collection = collectionFor(tx);
  if (collection && collection.phase !== "collecting")
    throw new Error("Registration after root finalization started");
}

function collecting(tx: object): CardCursorCollection {
  const collection = collectionFor(tx);
  if (!collection) throw new Error("Card demand requires a collecting transaction");
  assertCardRegistrationOpen(tx);
  return collection;
}

function cursorRef(): CursorRef {
  const state: CursorState = { state: "pending", value: null };
  const ref: CursorRef = Object.freeze({
    [cursorBrand]: true as const,
    [cursorStateKey]: state,
    get state() {
      return state.state;
    },
    get value() {
      if (state.state === "pending")
        throw new Error("Card cursor is not bound before root finalization");
      if (state.state === "discarded")
        throw new Error("Card cursor belongs to a rolled-back transaction");
      return state.value;
    },
  });
  return ref;
}

/** Register after locking the task owner; demand itself performs no SQL or owner locking. */
export function registerTaskCardUpsert(
  tx: AppDbOrTx,
  target: CardCursorTarget,
  options: CardCursorRecordOptions = {},
): CursorRef {
  const collection = collecting(tx);
  const ref = cursorRef();
  collection.intents.push({ ...target, kind: "upsert", options: { ...options }, ref });
  return ref;
}

/** Delete intents need captured identity only: the task can already be physically absent. */
export function registerTaskCardDelete(
  tx: AppDbOrTx,
  target: CardCursorTarget & { privateDelete?: boolean },
): CursorRef {
  const collection = collecting(tx);
  const ref = cursorRef();
  collection.intents.push({ ...target, kind: "delete", options: {}, ref });
  return ref;
}

/** Marker removal and its floor raise must belong to the same root transaction. */
export function registerCardFloor(tx: AppDbOrTx, projectId: string, floor: number): void {
  if (!Number.isSafeInteger(floor) || floor < 0) throw new Error("Invalid card journal floor");
  collecting(tx).intents.push({ kind: "floor", projectId, floor });
}

/** Register before finalization. A dropped upsert binds null; callbacks must perform no SQL. */
export function bindCardCursor(
  tx: AppDbOrTx,
  ref: CursorRef,
  bind: (value: number | null) => void,
): void {
  const collection = collecting(tx);
  if (!collection.intents.some((intent) => intent.kind !== "floor" && intent.ref === ref))
    throw new Error("Card cursor belongs to another transaction");
  collection.bindings.push({ ref, bind });
}

/** Lock/read checks (and SET LOCAL) only: no new owner work, demand or publication belongs here. */
export function registerRootFinalCheck(tx: AppDbOrTx, check: (tx: Tx) => Promise<void>): void {
  collecting(tx).checks.push(check);
}

export function discardCardCursorIntents(intents: readonly CardCursorIntent[]): void {
  for (const intent of intents) {
    if (intent.kind === "floor") continue;
    const state = stateFor(intent.ref);
    if (state) Object.assign(state, { state: "discarded", value: null });
  }
}

/** Internal root finalizer binding: every non-floor intent has a result, including drops. */
export function bindCardCursorResults(
  collection: CardCursorCollection,
  values: ReadonlyMap<CursorRef, number | null>,
): void {
  collection.phase = "binding";
  for (const [ref, value] of values) {
    const state = stateFor(ref);
    if (state?.state !== "pending") throw new Error("Card cursor cannot be bound twice");
    Object.assign(state, { state: value === null ? "dropped" : "bound", value });
  }
  for (const { ref, bind } of collection.bindings) bind(ref.value);
  collection.phase = "sealed";
}

export function taskCardTransactionState(tx: object): CardCursorCollection | undefined {
  return collectionFor(tx);
}

export function latestTaskCardCursor(tx: object, taskId: string): CursorRef | undefined {
  const intent = collectionFor(tx)?.intents.findLast(
    (intent) =>
      intent.kind === "upsert" && intent.taskId === taskId && intent.ref.state === "pending",
  );
  return intent?.kind === "upsert" ? intent.ref : undefined;
}

export function cancelCardCursor(tx: object, ref: CursorRef): void {
  const collection = collecting(tx);
  const intent = collection.intents.find((intent) => intent.kind !== "floor" && intent.ref === ref);
  if (!intent) return;
  collection.intents = collection.intents.filter((candidate) => candidate !== intent);
  collection.bindings = collection.bindings.filter((binding) => binding.ref !== ref);
  discardCardCursorIntents([intent]);
}

export function mergeCardCursorOptions(
  tx: object,
  ref: CursorRef,
  options: CardCursorRecordOptions,
): void {
  const collection = collecting(tx);
  collection.intents = collection.intents.map((intent) =>
    intent.kind === "upsert" && intent.ref === ref
      ? {
          ...intent,
          options: {
            armDueWork: intent.options.armDueWork !== false || options.armDueWork !== false,
            touchUpdatedAt:
              intent.options.touchUpdatedAt !== false || options.touchUpdatedAt !== false,
            boundaryFrame: intent.options.boundaryFrame === true && options.boundaryFrame === true,
          },
        }
      : intent,
  );
}

export function restoreCardCursorIntents(intents: readonly CardCursorIntent[]): void {
  for (const intent of intents) {
    if (intent.kind === "floor") continue;
    const state = stateFor(intent.ref);
    if (state?.state === "discarded") Object.assign(state, { state: "pending", value: null });
  }
}

export function taskCardTouchesUpdatedAt(tx: object, taskId: string): boolean {
  return (
    collectionFor(tx)?.intents.some(
      (intent) =>
        intent.kind === "upsert" &&
        intent.taskId === taskId &&
        intent.options.touchUpdatedAt !== false,
    ) ?? false
  );
}
