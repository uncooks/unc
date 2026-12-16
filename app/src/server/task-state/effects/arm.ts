import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { isAgentStartOwnerEffect } from "./start-owner";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { agentStartOwnerEffectRelevantSql } from "@/server/engine/spawn-owner-query";
import {
  assertCodeTargetExecutionBinding,
  freezeCodeTargetLaunch,
} from "@/server/engine/code-target-launch";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
/** Transaction-only task effect arming and exact origin loading. */
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql, getColumns } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { agents, tasks, taskEffectOrigins, taskEffects } from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { wakeEffectRecipients } from "./rearm";
import type { TaskEffectRow } from "./claim";
import {
  EffectIntentValidationError,
  validateEffectIntent,
  validatePreallocatedEffectIntent,
  type PreallocatedTaskEffectIntent,
  type TaskEffectIntent,
} from "./intents";

export interface ArmLifecycleEffectsOrigin {
  taskId: string;
  lifecycleEventId: string;
  originCycle: number;
}

declare const stableTaskEffectOriginKeyBrand: unique symbol;
export type StableTaskEffectOriginKey = string & {
  readonly [stableTaskEffectOriginKeyBrand]: true;
};

const originNamespaceSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const originOwnerKeySchema = z
  .string()
  .min(1)
  .max(447)
  .regex(/^[^\s\u0000-\u001f\u007f]+$/);
export const stableTaskEffectOriginKeySchema = z
  .string()
  .min(3)
  .max(512)
  .regex(/^[a-z][a-z0-9_]{0,63}:[^\s\u0000-\u001f\u007f]+$/)
  .transform((value) => value as StableTaskEffectOriginKey);

export interface ArmOriginKeyEffectsOrigin {
  demandAt?: Date;
  demandOrderId?: string;
  taskId: string;
  originKey: StableTaskEffectOriginKey;
  originCycle: number;
}

export interface TaskEffectOriginReservation {
  inserted: boolean;
  mutationHash: string | null;
  semanticMatches: boolean;
}

export class EffectOriginConflictError extends Error {
  readonly code = "EFFECT_ORIGIN_CONFLICT";

  constructor() {
    super("Effect origin semantic conflict");
    this.name = "EffectOriginConflictError";
  }
}

export function stableTaskEffectOriginKey(
  namespace: string,
  ownerKey: string,
): StableTaskEffectOriginKey {
  return stableTaskEffectOriginKeySchema.parse(
    `${originNamespaceSchema.parse(namespace)}:${originOwnerKeySchema.parse(ownerKey)}`,
  );
}

export function lifecycleEffectOriginKey(eventId: string): StableTaskEffectOriginKey {
  return stableTaskEffectOriginKey("lifecycle", z.ulid().parse(eventId));
}

/** Allocate stable row ids before state construction and invariant checking. */
export function preallocateEffectIntents(
  intents: readonly TaskEffectIntent[],
): PreallocatedTaskEffectIntent[] {
  if (intents.length > MAX_EFFECT_INTENTS) {
    throw new EffectIntentValidationError(
      "unknown",
      `effect set exceeds the ${String(MAX_EFFECT_INTENTS)} intent limit`,
    );
  }
  const identities = new Set<string>();
  return intents.map((intent) => {
    // Fail malformed intents before any caller-owned transition callback runs.
    validateEffectIntent(intent);
    const identity = `${intent.kind}\0${intent.target}`;
    if (identities.has(identity)) {
      throw new EffectIntentValidationError(
        intent.kind,
        `duplicate target ${intent.target} in one transition`,
      );
    }
    identities.add(identity);
    return { ...intent, id: ulid() };
  });
}

/** Arm an effect set against one immutable lifecycle fact. */
export async function armLifecycleEffects(
  tx: Tx,
  origin: ArmLifecycleEffectsOrigin,
  intents: readonly PreallocatedTaskEffectIntent[],
  now?: Date,
  locked?: ReservationOwnerRows,
): Promise<TaskEffectRow[]> {
  return armOriginKeyEffects(
    tx,
    {
      taskId: origin.taskId,
      originKey: lifecycleEffectOriginKey(origin.lifecycleEventId),
      originCycle: origin.originCycle,
    },
    intents,
    now,
    locked,
  );
}

/** Arm an effect set against one immutable relational owner key. */
export async function armOriginKeyEffects(
  tx: Tx,
  origin: ArmOriginKeyEffectsOrigin,
  intents: readonly PreallocatedTaskEffectIntent[],
  now?: Date,
  locked?: ReservationOwnerRows,
): Promise<TaskEffectRow[]> {
  return armReservedOriginKeyEffects(
    tx,
    origin,
    await reserveOriginKeyHeader(tx, origin, intents, null, locked),
    now,
  );
}

/** Arm the effects of a header this transaction already reserved. */
export async function armReservedOriginKeyEffects(
  tx: Tx,
  origin: ArmOriginKeyEffectsOrigin,
  reservation: Awaited<ReturnType<typeof reserveOriginKeyHeader>>,
  now?: Date,
): Promise<TaskEffectRow[]> {
  const { validated, originKey } = reservation;
  if (!reservation.semanticMatches) throwOriginConflict(origin, validated[0]);
  let inserted: TaskEffectRow[] = [];
  let startOwnerInserted = false;
  if (validated.length > 0) {
    const returned = await insertEffectRows(
      tx,
      validated.map((intent) => effectRowValues(origin, originKey, intent, now)),
    );
    startOwnerInserted = returned.some((row) => row.startOwnerRelevant);
    inserted = returned.map(({ startOwnerRelevant: _relevant, ...row }) => row);
  }

  // A header this transaction inserted has no earlier rows, so a complete
  // insert is the whole set.
  const rows =
    reservation.inserted && inserted.length === validated.length
      ? inserted
      : await loadOriginRows(tx, origin.taskId, originKey);
  if (rows.length !== validated.length) {
    throwOriginConflict(origin, validated[0]);
  }
  if (startOwnerInserted) {
    await declareTaskEntitySources(tx, origin.taskId, ["task_effects.start_owner"]);
  }
  await wakeEffectRecipients(
    tx,
    rows.map((row) => row.id),
    now,
    rows.map((row) => row.effectKind),
  );
  return validated.map((expected) => {
    const row = rows.find(
      (candidate) => candidate.effectKind === expected.kind && candidate.target === expected.target,
    );
    if (!row) throwOriginConflict(origin, expected);
    assertOriginWinner(origin, originKey, row, expected);
    return row;
  });
}

type ValidatedEffectIntent = ReturnType<typeof validatePreallocatedEffectIntent> & { id: string };

const EFFECT_ORIGIN_CONFLICT = {
  target: [taskEffects.taskId, taskEffects.originKey, taskEffects.effectKind, taskEffects.target],
  where: sql`${taskEffects.originKey} IS NOT NULL`,
};

function effectRowValues(
  origin: ArmOriginKeyEffectsOrigin,
  originKey: StableTaskEffectOriginKey,
  intent: ValidatedEffectIntent,
  now: Date | undefined,
) {
  return {
    id: intent.id,
    demandAt: origin.demandAt ?? now ?? dbNow(),
    demandOrderId: origin.demandOrderId ?? intent.id,
    originKey,
    taskId: origin.taskId,
    effectKind: intent.kind,
    target: intent.target,
    availableAt: now
      ? new Date(now.getTime() + intent.delaySeconds * 1000)
      : intent.delaySeconds === 0
        ? dbNow()
        : dbNowPlus(sql`(${intent.delaySeconds} * interval '1 second')`),
    delaySeconds: intent.delaySeconds,
    runtimeId: intent.runtimeOwner?.runtimeId ?? null,
    agentId: intent.runtimeOwner?.agentId ?? null,
    executionGeneration: intent.runtimeOwner?.executionGeneration ?? null,
    spawnIncarnationId: intent.runtimeOwner?.spawnIncarnationId ?? null,
    turnEpoch: intent.runtimeOwner?.turnEpoch ?? null,
    originCycle: origin.originCycle,
    payload: intent.payload,
    ...(intent.kind === "result_publish"
      ? { resultPublishStage: "intent" as const, resultPublishCallAttempts: 0 }
      : {}),
  };
}

/** Eligibility is returned with start-effect inserts, without another database statement. */
async function insertEffectRows(
  tx: Tx,
  values: ReturnType<typeof effectRowValues>[],
): Promise<(TaskEffectRow & { startOwnerRelevant?: boolean })[]> {
  if (values.length === 0) return [];
  const insert = tx.insert(taskEffects).values(values).onConflictDoNothing(EFFECT_ORIGIN_CONFLICT);
  if (!values.some(isAgentStartOwnerEffect)) {
    const rows = await insert.returning();
    if (rows.length) wakeDueWorkJobs(["socket-free-effects"]);
    return rows;
  }
  const armed = tx.$with("armed_start").as(insert.returning());
  const rows = await tx
    .with(armed)
    .select({
      ...getColumns(armed),
      startOwnerRelevant: agentStartOwnerEffectRelevantSql("armed_start"),
    })
    .from(armed);
  if (rows.length) wakeDueWorkJobs(["socket-free-effects"]);
  return rows;
}

/**
 * Arm several independent origin-key effect sets with one header insert, one
 * effect insert and one recipient wake. Only for intents that freeze no
 * code-target launch (no `runtime_spawn`/`runtime_wake`). A set whose header
 * already exists takes {@link armOriginKeyEffects}, which verifies the
 * committed winner. Returns each set's rows in input order.
 */
export async function armOriginKeyEffectSets(
  tx: Tx,
  sets: readonly {
    origin: ArmOriginKeyEffectsOrigin;
    intents: readonly PreallocatedTaskEffectIntent[];
  }[],
  now?: Date,
): Promise<TaskEffectRow[][]> {
  if (sets.length <= 1) {
    const [only] = sets;
    return only ? [await armOriginKeyEffects(tx, only.origin, only.intents, now)] : [];
  }
  const prepared = sets.map(({ origin, intents }) => {
    if (intents.length > MAX_EFFECT_INTENTS) {
      throw new EffectIntentValidationError(
        "unknown",
        `effect set exceeds the ${String(MAX_EFFECT_INTENTS)} intent limit`,
      );
    }
    if (intents.some((intent) => intent.kind === "runtime_spawn" || intent.kind === "runtime_wake"))
      throw new Error("launch-freezing effects arm one origin at a time");
    const validated: ValidatedEffectIntent[] = intents.map((intent) => ({
      ...validatePreallocatedEffectIntent(intent),
      id: z.ulid().parse(intent.id),
    }));
    const originKey = stableTaskEffectOriginKeySchema.parse(origin.originKey);
    return {
      origin,
      intents,
      originKey,
      validated,
      semanticHash: semanticSetHash(origin.originCycle, validated),
    };
  });
  const headers = await tx
    .insert(taskEffectOrigins)
    .values(
      prepared.map((set) => ({
        taskId: set.origin.taskId,
        originKey: set.originKey,
        semanticHash: set.semanticHash,
        mutationHash: null,
        effectCount: set.validated.length,
      })),
    )
    .onConflictDoNothing({ target: [taskEffectOrigins.taskId, taskEffectOrigins.originKey] })
    .returning();
  const freshKeys = new Set(headers.map((header) => `${header.taskId}\0${header.originKey}`));
  const fresh = prepared.filter((set) => freshKeys.has(`${set.origin.taskId}\0${set.originKey}`));
  const freshValues = fresh.flatMap((set) =>
    set.validated.map((intent) => effectRowValues(set.origin, set.originKey, intent, now)),
  );
  const inserted = await insertEffectRows(tx, freshValues);
  await wakeEffectRecipients(
    tx,
    inserted.map((row) => row.id),
    now,
    inserted.map((row) => row.effectKind),
  );
  for (const taskId of new Set(
    inserted.filter((row) => row.startOwnerRelevant).map((row) => row.taskId),
  )) {
    await declareTaskEntitySources(tx, taskId, ["task_effects.start_owner"]);
  }
  const results: TaskEffectRow[][] = [];
  for (const set of prepared) {
    if (!fresh.includes(set)) {
      results.push(await armOriginKeyEffects(tx, set.origin, set.intents, now));
      continue;
    }
    // A header this statement inserted has no earlier rows.
    const rows = inserted
      .filter((row) => row.taskId === set.origin.taskId && row.originKey === set.originKey)
      .map(({ startOwnerRelevant: _relevant, ...row }) => row);
    if (rows.length !== set.validated.length) throwOriginConflict(set.origin, set.validated[0]);
    results.push(
      set.validated.map((expected) => {
        const row = rows.find(
          (candidate) =>
            candidate.effectKind === expected.kind && candidate.target === expected.target,
        );
        if (!row) throwOriginConflict(set.origin, expected);
        assertOriginWinner(set.origin, set.originKey, row, expected);
        return row;
      }),
    );
  }
  return results;
}

export interface ReservationOwnerRows {
  task: Pick<
    typeof tasks.$inferSelect,
    | "id"
    | "projectId"
    | "remoteId"
    | "baseBranch"
    | "deliveryCode"
    | "codeTarget"
    | "codeTargetRemoteHeadSha"
    | "codeTargetAdoptFromSha"
    | "codeTargetEpoch"
  >;
  agents: readonly Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "wireName" | "executionRepo"
  >[];
}

/** Reserve the immutable header before a presentation owner CAS. */
export async function reserveOriginKeyHeader(
  tx: Tx,
  origin: ArmOriginKeyEffectsOrigin,
  intents: readonly PreallocatedTaskEffectIntent[],
  mutationHash: string | null,
  /** The origin task row and agent rows this transaction already holds locked. */
  locked?: ReservationOwnerRows,
): Promise<
  TaskEffectOriginReservation & {
    originKey: StableTaskEffectOriginKey;
    validated: (ReturnType<typeof validatePreallocatedEffectIntent> & { id: string })[];
  }
> {
  if (intents.length > MAX_EFFECT_INTENTS) {
    throw new EffectIntentValidationError(
      "unknown",
      `effect set exceeds the ${String(MAX_EFFECT_INTENTS)} intent limit`,
    );
  }
  // Freeze once per owner. Replays recover the admitted value, never task state.
  const frozenIntents: PreallocatedTaskEffectIntent[] = [];
  for (const intent of intents) {
    if (intent.kind !== "runtime_spawn" && intent.kind !== "runtime_wake") {
      frozenIntents.push(intent);
      continue;
    }
    const lockedAgent = locked?.agents.find(
      (agent) => String(agent.id) === intent.target && agent.taskId === origin.taskId,
    );
    const ownerRows =
      locked?.task.id === origin.taskId && lockedAgent !== undefined
        ? [
            {
              task: locked.task,
              wireName: lockedAgent.wireName,
              executionRepo: lockedAgent.executionRepo,
            },
          ]
        : await tx
            .select({
              task: tasks,
              wireName: agents.wireName,
              executionRepo: agents.executionRepo,
            })
            .from(tasks)
            .innerJoin(agents, eq(agents.taskId, tasks.id))
            .where(and(eq(tasks.id, origin.taskId), eq(agents.id, Number(intent.target))))
            .limit(1);
    const owner = ownerRows.at(0);
    if (!owner?.task.codeTarget || owner.wireName !== "coordinator") {
      frozenIntents.push(intent);
      continue;
    }

    const [saved] = await tx
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, origin.taskId),
          eq(taskEffects.originKey, origin.originKey),
          eq(taskEffects.effectKind, intent.kind),
          eq(taskEffects.target, intent.target),
        ),
      )
      .limit(1);
    const savedLaunch =
      saved &&
      typeof saved.payload === "object" &&
      saved.payload !== null &&
      "codeTargetLaunch" in saved.payload
        ? codeTargetLaunchSchema.parse(saved.payload.codeTargetLaunch)
        : undefined;
    const codeTargetLaunch =
      savedLaunch ?? intent.payload.codeTargetLaunch ?? freezeCodeTargetLaunch(owner.task);
    await assertCodeTargetExecutionBinding(tx, owner.task, owner.executionRepo, codeTargetLaunch);
    if (intent.kind === "runtime_spawn") {
      frozenIntents.push({ ...intent, payload: { ...intent.payload, codeTargetLaunch } });
    } else {
      frozenIntents.push({ ...intent, payload: { ...intent.payload, codeTargetLaunch } });
    }
  }
  const validated = frozenIntents.map((intent) => ({
    ...validatePreallocatedEffectIntent(intent),
    id: z.ulid().parse(intent.id),
  }));
  const originKey = stableTaskEffectOriginKeySchema.parse(origin.originKey);
  const semanticHash = semanticSetHash(origin.originCycle, validated);
  const inserted = await tx
    .insert(taskEffectOrigins)
    .values({
      taskId: origin.taskId,
      originKey,
      semanticHash,
      mutationHash,
      effectCount: validated.length,
    })
    .onConflictDoNothing({ target: [taskEffectOrigins.taskId, taskEffectOrigins.originKey] })
    .returning();
  const [originOwner] =
    inserted.length > 0
      ? inserted
      : await tx
          .select({
            semanticHash: taskEffectOrigins.semanticHash,
            mutationHash: taskEffectOrigins.mutationHash,
            effectCount: taskEffectOrigins.effectCount,
          })
          .from(taskEffectOrigins)
          .where(
            and(
              eq(taskEffectOrigins.taskId, origin.taskId),
              eq(taskEffectOrigins.originKey, originKey),
            ),
          )
          .limit(1);
  if (!originOwner) throwOriginConflict(origin, validated[0]);
  return {
    inserted: inserted.length > 0,
    mutationHash: originOwner.mutationHash,
    semanticMatches:
      originOwner.semanticHash === semanticHash && originOwner.effectCount === validated.length,
    originKey,
    validated,
  };
}

/** Load and verify the immutable winner for a stable origin, if one exists. */
export async function loadOriginKeyEffectSet(
  tx: Tx,
  origin: ArmOriginKeyEffectsOrigin,
): Promise<TaskEffectRow[] | null> {
  const originKey = stableTaskEffectOriginKeySchema.parse(origin.originKey);
  const [originOwner] = await tx
    .select({
      semanticHash: taskEffectOrigins.semanticHash,
      effectCount: taskEffectOrigins.effectCount,
    })
    .from(taskEffectOrigins)
    .where(
      and(eq(taskEffectOrigins.taskId, origin.taskId), eq(taskEffectOrigins.originKey, originKey)),
    )
    .limit(1);
  if (!originOwner) return null;

  const rows = await loadOriginRows(tx, origin.taskId, originKey);
  if (rows.length !== originOwner.effectCount) throwOriginConflict(origin);
  const validated = rows.map((row) => {
    let intent;
    try {
      intent = validateEffectIntent(persistedIntent(row));
    } catch {
      throwOriginConflict(origin);
    }
    assertOriginWinner(origin, originKey, row, intent);
    return intent;
  });
  if (semanticSetHash(origin.originCycle, validated) !== originOwner.semanticHash) {
    throwOriginConflict(origin);
  }
  return rows;
}

function persistedIntent(row: TaskEffectRow): TaskEffectIntent {
  return {
    kind: row.effectKind,
    target: row.target,
    payload: row.payload,
    ...(row.delaySeconds === null ? {} : { delaySeconds: row.delaySeconds }),
    ...(row.runtimeId === null || row.agentId === null || row.executionGeneration === null
      ? {}
      : {
          runtimeOwner: {
            runtimeId: row.runtimeId,
            agentId: row.agentId,
            executionGeneration: row.executionGeneration,
            ...(row.spawnIncarnationId === null
              ? {}
              : { spawnIncarnationId: row.spawnIncarnationId }),
            ...(row.turnEpoch === null ? {} : { turnEpoch: row.turnEpoch }),
          },
        }),
  } as TaskEffectIntent;
}

function semanticIntent(intent: ReturnType<typeof validateEffectIntent>) {
  return {
    kind: intent.kind,
    target: intent.target,
    payload: intent.payload,
    runtimeOwner: intent.runtimeOwner,
    delaySeconds: intent.delaySeconds,
  };
}

function semanticSetHash(
  originCycle: number,
  intents: readonly ReturnType<typeof validateEffectIntent>[],
): string {
  const effects = intents.map(semanticIntent).sort((left, right) => {
    const leftKey = `${left.kind}\0${left.target}`;
    const rightKey = `${right.kind}\0${right.target}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return hashTaskStatePayload({ originCycle, effects });
}

function throwOriginConflict(
  _origin: ArmOriginKeyEffectsOrigin,
  _expected?: Pick<ReturnType<typeof validateEffectIntent>, "kind" | "target">,
): never {
  throw new EffectOriginConflictError();
}

function loadOriginRows(
  tx: Tx,
  taskId: string,
  originKey: StableTaskEffectOriginKey,
): Promise<TaskEffectRow[]> {
  return tx
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.originKey, originKey)))
    .limit(MAX_EFFECT_INTENTS + 1);
}

function assertOriginWinner(
  origin: ArmOriginKeyEffectsOrigin,
  originKey: StableTaskEffectOriginKey,
  row: TaskEffectRow,
  validatedExpected: ReturnType<typeof validateEffectIntent>,
): void {
  let validatedPersisted;
  try {
    validatedPersisted = validateEffectIntent(persistedIntent(row));
  } catch {
    throwOriginConflict(origin, validatedExpected);
  }
  if (
    row.originCycle !== origin.originCycle ||
    (row.delaySeconds ?? 0) !== validatedExpected.delaySeconds ||
    row.runtimeId !== (validatedExpected.runtimeOwner?.runtimeId ?? null) ||
    row.agentId !== (validatedExpected.runtimeOwner?.agentId ?? null) ||
    row.executionGeneration !== (validatedExpected.runtimeOwner?.executionGeneration ?? null) ||
    row.spawnIncarnationId !== (validatedExpected.runtimeOwner?.spawnIncarnationId ?? null) ||
    row.turnEpoch !== (validatedExpected.runtimeOwner?.turnEpoch ?? null) ||
    !isDeepStrictEqual(semanticIntent(validatedPersisted), semanticIntent(validatedExpected))
  ) {
    throwOriginConflict({ ...origin, originKey }, validatedExpected);
  }
}

/** Load one semantic origin-key winner without taking or changing its lease. */
export async function loadOriginKeyEffect(
  tx: Tx,
  origin: ArmOriginKeyEffectsOrigin,
  expected: PreallocatedTaskEffectIntent,
): Promise<TaskEffectRow | null> {
  const originKey = stableTaskEffectOriginKeySchema.parse(origin.originKey);
  const validatedExpected = validatePreallocatedEffectIntent(expected);
  const [row] = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, origin.taskId),
        eq(taskEffects.originKey, originKey),
        eq(taskEffects.effectKind, validatedExpected.kind),
        eq(taskEffects.target, validatedExpected.target),
      ),
    )
    .limit(1);
  if (!row) {
    const [other] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, origin.taskId), eq(taskEffects.originKey, originKey)))
      .limit(1);
    if (!other) return null;
    throwOriginConflict(origin, validatedExpected);
  }
  assertOriginWinner(origin, originKey, row, validatedExpected);
  return row;
}

/** Independent lifecycle origins retain the canonical batch header/effect semantics. */
export async function armLifecycleEffectSets(
  tx: Tx,
  sets: readonly {
    origin: ArmLifecycleEffectsOrigin;
    intents: readonly PreallocatedTaskEffectIntent[];
  }[],
) {
  return armOriginKeyEffectSets(
    tx,
    sets.map(({ origin, intents }) => ({
      origin: {
        taskId: origin.taskId,
        originCycle: origin.originCycle,
        originKey: lifecycleEffectOriginKey(origin.lifecycleEventId),
      },
      intents,
    })),
  );
}
