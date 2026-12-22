import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import {
  terminallyRemovePendingInput,
  pendingInputTerminalRemovalIdentity,
} from "@/server/engine/pending-input-outbox";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  lockNormalTaskCreation,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import { canDiscloseMemoryStage, handOffRestrictedMemoryRepair } from "./conflict-access";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { collectMemoryChangesPublication } from "@/server/engine/memory/stage-publication";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  agents,
  memories,
  roles,
  memoryStages,
  pendingAgentInputs,
  projects,
  tasks,
  taskStates,
  taskEffects,
  type MemoryConflictMaterialization,
} from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
} from "@/server/task-state/effects/lease";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { sendRuntimeCommand, writeAgentFilesCommand } from "@/server/runtime/commands";
import { wireCommandId } from "@/server/runtime/command-id";
import { writeAgentFilesResultSchema, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { MEMORY_CONFLICT_NOTIFICATION_PENDING } from "@/server/engine/messages";

registerRuntimePolicyError("AccountDeletionStartedError", AccountDeletionStartedError.prototype);
registerRuntimePolicyError("ProjectDeletionStartedError", ProjectDeletionStartedError.prototype);

export interface MemoryConflictHead {
  stageId: string;
  revision: number;
  seq: number;
}
interface ArmInput {
  taskId: string;
  pendingInputId: string;
  recipientAgentId: number;
  heads: readonly MemoryConflictHead[];
}
const headKey = (head: MemoryConflictHead) => `${head.stageId}.${String(head.revision)}`;
const digest = (value: readonly (readonly MemoryConflictHead[] | string | number | null)[]) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const same = isDeepStrictEqual;

async function publishMaterializationChange(tx: Tx, taskId: string): Promise<void> {
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (task) collectMemoryChangesPublication(tx, task.projectId, [taskId]);
}

/** Arm the immutable notice's file prerequisite in the notice-creation transaction. */
export async function armMemoryConflictMaterialize(tx: Tx, input: ArmInput): Promise<void> {
  const [agent] = await tx.select().from(agents).where(eq(agents.id, input.recipientAgentId));
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId));
  const [row] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.id, input.pendingInputId),
        eq(pendingAgentInputs.targetAgentId, input.recipientAgentId),
      ),
    )
    .for("update");
  if (!agent || !state || !row) return;
  const heads = input.heads
    .map(({ stageId, revision, seq }) => ({ stageId, revision, seq }))
    .sort((a, b) => a.stageId.localeCompare(b.stageId));
  const incarnationId = agent.turnIncarnationId;
  const executionGeneration = agent.executionGeneration;
  const prior = row.materialization;
  const unchanged =
    prior &&
    same(prior.heads, heads) &&
    prior.incarnationId === incarnationId &&
    prior.executionGeneration === executionGeneration;
  const materialization: MemoryConflictMaterialization = unchanged
    ? prior
    : {
        heads,
        incarnationId,
        executionGeneration,
        status: "materializing",
        attempts: 0,
        ackedBatches: [],
        lastError: null,
      };
  if (!unchanged)
    await tx
      .update(pendingAgentInputs)
      .set({ materialization })
      .where(eq(pendingAgentInputs.id, row.id));
  if (!unchanged) await publishMaterializationChange(tx, input.taskId);
  if (materialization.status === "materialized") return;
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey(
        "memory_conflict_materialize",
        `${row.id}:${digest([heads, incarnationId, executionGeneration])}`,
      ),
    },
    preallocateEffectIntents([
      {
        kind: "memory_conflict_materialize",
        target: String(input.recipientAgentId),
        payload: {
          pendingInputId: row.id,
          recipientAgentId: input.recipientAgentId,
          heads,
          incarnationId,
          executionGeneration,
        },
      },
    ]),
  );
}

/** A held notice follows the current process without editing its payload or content hash. */
export async function ensureMemoryConflictMaterialized(
  db: AppDb,
  pendingInputId: string,
  recipientAgentId: number,
  incarnationId: string,
  executionGeneration: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ taskId: pendingAgentInputs.taskId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, pendingInputId));
    if (!found) return false;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, found.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, found.taskId))
      .for("update");
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, recipientAgentId))
      .for("update");
    const [row] = await tx
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, pendingInputId))
      .for("update");
    if (!row?.materialization) return row !== undefined;
    if (
      !agent ||
      agent.turnIncarnationId !== incarnationId ||
      agent.executionGeneration !== executionGeneration
    )
      return false;
    const [recipient] = await tx
      .select({ kind: tasks.kind, validator: roles.isValidator })
      .from(tasks)
      .innerJoin(roles, eq(roles.id, agent.roleId))
      .where(eq(tasks.id, agent.taskId));
    const bit = (await loadAgentManagerAuthority(tx, agent.id))
      ? 4
      : recipient?.validator
        ? 8
        : agent.wireName === "coordinator"
          ? 2
          : 1;
    for (const head of row.materialization.heads) {
      if (!(await canDiscloseMemoryStage(tx, head.stageId, bit))) {
        await handOffRestrictedMemoryRepair(tx, row.taskId);
        return false;
      }
    }
    if (
      row.materialization.status === "materialized" &&
      row.materialization.incarnationId === incarnationId &&
      row.materialization.executionGeneration === executionGeneration
    )
      return true;
    await armMemoryConflictMaterialize(tx, {
      taskId: row.taskId,
      pendingInputId,
      recipientAgentId,
      heads: row.materialization.heads,
    });
    return false;
  });
}

/** Check under the head lock so resolution cannot race a file-write dispatch. */
export async function assertMemoryConflictResolutionReady(
  db: AppDbOrTx,
  stageId: string,
  revision: number,
): Promise<void> {
  const held =
    await db.execute(sql`SELECT 1 FROM ${pendingAgentInputs} p JOIN ${agents} a ON a.id = p.target_agent_id
    WHERE p.materialization IS NOT NULL AND p.materialization->'heads' @> ${JSON.stringify([{ stageId, revision }])}::jsonb
      AND (p.materialization->>'status' <> 'materialized' OR p.dispatch_claimed_at IS NULL
        OR p.materialization->>'incarnationId' IS DISTINCT FROM a.turn_incarnation_id::text
        OR (p.materialization->>'executionGeneration')::integer IS DISTINCT FROM a.execution_generation)
    LIMIT 1`);
  if (held.rows.length > 0) throw new Error(MEMORY_CONFLICT_NOTIFICATION_PENDING);
}

const witnessSchema = EFFECT_INTENT_SPECS.memory_conflict_materialize.payloadSchema.extend({
  taskId: z.string(),
  effectId: z.string(),
  leaseToken: z.string(),
  batchHeads: z.array(z.object({ stageId: z.string(), revision: z.number(), seq: z.number() })),
});
type Witness = z.infer<typeof witnessSchema>;

/** Runtime gate (when dispatched), account/project, task/state, recipient, lease, heads, notice. */
async function lockWitness(tx: Tx, args: Witness) {
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, args.taskId));
  if (!task) throw new CommandNotDispatchedError("memory conflict task missing");
  await lockNormalTaskCreation(tx, task.projectId);
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, args.taskId)).for(TASK_ROW_LOCK);
  await tx
    .select({ id: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, args.taskId))
    .for("update");
  const [agent] = await tx
    .select()
    .from(agents)
    .where(eq(agents.id, args.recipientAgentId))
    .for("update");
  if (
    !agent ||
    agent.taskId !== args.taskId ||
    agent.turnIncarnationId !== args.incarnationId ||
    agent.executionGeneration !== args.executionGeneration
  )
    throw new CommandNotDispatchedError("memory conflict recipient incarnation changed");
  const lease = await lockActiveEffectLeaseForCommit(tx, {
    id: args.effectId,
    leaseToken: args.leaseToken,
  });
  if (lease.outcome !== "applied")
    throw new CommandNotDispatchedError("memory conflict materialization lease expired");
  const heads =
    args.batchHeads.length === 0
      ? []
      : await tx
          .select()
          .from(memoryStages)
          .where(
            inArray(
              memoryStages.id,
              args.batchHeads.map((h) => h.stageId),
            ),
          )
          .orderBy(memoryStages.id)
          .for("share");
  if (
    args.batchHeads.some(
      (expected) =>
        !heads.some(
          (head) =>
            head.id === expected.stageId &&
            head.revision === expected.revision &&
            head.status === "conflict",
        ),
    )
  )
    throw new CommandNotDispatchedError("memory conflict head resolved or changed");
  const [recipient] = await tx
    .select({ kind: tasks.kind, validator: roles.isValidator })
    .from(tasks)
    .innerJoin(roles, eq(roles.id, agent.roleId))
    .where(eq(tasks.id, agent.taskId));
  const bit = (await loadAgentManagerAuthority(tx, agent.id))
    ? 4
    : recipient?.validator
      ? 8
      : agent.wireName === "coordinator"
        ? 2
        : 1;
  for (const head of heads) {
    if (head.memoryId)
      await tx
        .select({ id: memories.id })
        .from(memories)
        .where(eq(memories.id, head.memoryId))
        .for("share");
    if (!(await canDiscloseMemoryStage(tx, head.id, bit)))
      throw new CommandNotDispatchedError(
        "Manager repair required; recipient cannot access this memory",
      );
  }
  const [row] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.id, args.pendingInputId))
    .for("update");
  if (
    !row ||
    row.targetAgentId !== args.recipientAgentId ||
    !row.materialization ||
    row.materialization.incarnationId !== args.incarnationId ||
    row.materialization.executionGeneration !== args.executionGeneration ||
    !same(row.materialization.heads, args.heads)
  )
    throw new CommandNotDispatchedError("memory conflict notice changed");
  return { agent, row, materialization: row.materialization, effect: lease.effect };
}
async function lockWitnessForSend(tx: Tx, args: Witness) {
  const held = await lockWitness(tx, args);
  if (
    (
      await lockEffectLeaseForSend(
        tx,
        { id: args.effectId, leaseToken: args.leaseToken },
        { heldEffect: held.effect },
      )
    ).outcome !== "applied"
  )
    throw new CommandNotDispatchedError("memory conflict materialization lease expired");
}

const materializationDispatchPolicy = defineDispatchPolicy(
  "memory-conflict-files",
  witnessSchema,
  async ({ db, authority }, args, dispatch) => {
    const sent = await authority.runFenced(db, async (writer) => {
      await lockWitnessForSend(writer as Tx, args);
      dispatch?.();
      return true;
    });
    if (sent !== true)
      throw new CommandNotDispatchedError("memory conflict runtime authority changed");
  },
);

export interface MemoryConflictFileBatch {
  heads: MemoryConflictHead[];
  files: { relativePath: string; content: string }[];
}
/** Account for JSON-escaped content with 512 KiB transport margin. */
export function batchMemoryConflictFiles(input: {
  projectSlug: string;
  agentId: number;
  incarnationId: string;
  executionGeneration: number;
  heads: readonly (MemoryConflictHead & { content: string })[];
}): MemoryConflictFileBatch[] {
  const result: MemoryConflictFileBatch[] = [];
  let batch: MemoryConflictFileBatch = { heads: [], files: [] };
  const fits = (files: MemoryConflictFileBatch["files"]) =>
    files.length <= 64 &&
    files.every((file) => Buffer.byteLength(file.content, "utf8") <= 1024 * 1024) &&
    files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content, "utf8"), 0) <=
      6 * 1024 * 1024 &&
    Buffer.byteLength(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: "0".repeat(200),
        command: writeAgentFilesCommand({
          agentId: String(input.agentId),
          projectSlug: input.projectSlug,
          expectedExecutionGeneration: input.executionGeneration,
          expectedSpawnIncarnationId: input.incarnationId,
          files,
        }),
      }),
      "utf8",
    ) <
      8 * 1024 * 1024 - 512 * 1024;
  for (const head of input.heads) {
    const pair = [
      { relativePath: `${input.projectSlug}/mem/${String(head.seq)}.md`, content: head.content },
      {
        relativePath: `${input.projectSlug}/mem/.${String(head.seq)}.md.version`,
        content: `s${head.stageId}.${String(head.revision)}`,
      },
    ];
    if (!fits([...batch.files, ...pair]) && batch.heads.length > 0) {
      result.push(batch);
      batch = { heads: [], files: [] };
    }
    if (!fits(pair)) throw new Error("memory conflict file exceeds runtime transport limits");
    batch.heads.push({ stageId: head.stageId, revision: head.revision, seq: head.seq });
    batch.files.push(...pair);
  }
  if (batch.heads.length > 0) result.push(batch);
  return result;
}

/** Caller holds the task/state locks; live repair prerequisites remain durable. */
export async function obsoleteResolvedNoticeInTransaction(
  tx: Tx,
  input: ArmInput,
  allowSuperseded = false,
  activeEffectId?: string,
): Promise<boolean> {
  const heads =
    input.heads.length === 0
      ? []
      : await tx
          .select()
          .from(memoryStages)
          .where(
            inArray(
              memoryStages.id,
              input.heads.map((h) => h.stageId),
            ),
          )
          .orderBy(memoryStages.id)
          .for("share");
  if (
    input.heads.some((expected) =>
      heads.some(
        (head) =>
          head.id === expected.stageId &&
          (allowSuperseded
            ? head.revision === expected.revision && head.status === "conflict"
            : head.status === "pending" || head.status === "conflict"),
      ),
    )
  )
    return false;
  return retireMemoryConflictNoticeInTransaction(tx, input, activeEffectId);
}

async function retireMemoryConflictNoticeInTransaction(
  tx: Tx,
  input: ArmInput,
  activeEffectId?: string,
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.id, input.pendingInputId))
    .for("update");
  if (!row?.materialization || !same(row.materialization.heads, input.heads))
    return row === undefined;
  await tx
    .update(pendingAgentInputs)
    .set({ materialization: null })
    .where(eq(pendingAgentInputs.id, row.id));

  const result = await terminallyRemovePendingInput(tx, {
    identity: pendingInputTerminalRemovalIdentity(row),
    reason: "dropped",
  });
  if (!result.removed) throw new Error("obsolete memory repair notice removal lost its identity");
  // Task/state locks fence this leaf settlement inside the terminal-removal transaction.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary
  await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "memory_conflict_materialize"),
        activeEffectId ? ne(taskEffects.id, activeEffectId) : undefined,
        sql`${taskEffects.payload}->>'pendingInputId' = ${row.id}`,
        inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
      ),
    );
  await declareTaskEntitySources(tx, input.taskId, ["task_effects"]);
  await armMemoryRetentionAfterPinRelease(tx, input.taskId);
  await publishMaterializationChange(tx, input.taskId);
  return true;
}

/** Caller holds task/state and exact repair-head locks; replacement owns every unresolved prerequisite. */
export async function supersedeMemoryConflictNoticesAfterManagerRepair(
  tx: Tx,
  input: {
    taskId: string;
    replacementPendingInputId: string;
    resolvedHeads: readonly MemoryConflictHead[];
    unresolvedHeads: readonly MemoryConflictHead[];
  },
): Promise<void> {
  if (!input.resolvedHeads.length) return;
  const expected = [...input.resolvedHeads, ...input.unresolvedHeads];
  const current = await tx
    .select()
    .from(memoryStages)
    .where(
      and(
        eq(memoryStages.ownerTaskId, input.taskId),
        inArray(
          memoryStages.id,
          expected.map((head) => head.stageId),
        ),
      ),
    )
    .orderBy(memoryStages.id)
    .for("share");
  const matches = (a: MemoryConflictHead, b: MemoryConflictHead) =>
    a.stageId === b.stageId && a.revision === b.revision && a.seq === b.seq;
  if (
    expected.some(
      (head) =>
        !current.some(
          (row) =>
            row.id === head.stageId &&
            row.revision === head.revision &&
            row.seq === head.seq &&
            row.status ===
              (input.resolvedHeads.some((resolved) => matches(resolved, head))
                ? "pending"
                : "conflict"),
        ),
    )
  )
    throw new Error("Memory repair transfer head changed");
  const [replacement] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.id, input.replacementPendingInputId),
        eq(pendingAgentInputs.taskId, input.taskId),
      ),
    )
    .for("update");
  const replacementHeads = replacement?.materialization?.heads ?? [];
  if (
    !replacement ||
    replacementHeads.length !== input.unresolvedHeads.length ||
    input.unresolvedHeads.some((head) => !replacementHeads.some((next) => matches(next, head)))
  )
    throw new Error("Memory repair transfer has no replacement prerequisite");
  // A manager resolution advances exactly one conflict revision into its clean pending head.
  const priorResolvedHeads = input.resolvedHeads.map((head) => ({
    ...head,
    revision: head.revision - 1,
  }));
  const notices = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.taskId),
        ne(pendingAgentInputs.id, replacement.id),
        sql`${pendingAgentInputs.materialization} IS NOT NULL`,
      ),
    )
    .orderBy(pendingAgentInputs.id);
  for (const notice of notices) {
    const heads = notice.materialization?.heads;
    if (
      !heads?.some((head) => priorResolvedHeads.some((resolved) => matches(resolved, head))) ||
      !heads.every((head) =>
        [...priorResolvedHeads, ...input.unresolvedHeads].some((covered) => matches(covered, head)),
      )
    )
      continue;
    await retireMemoryConflictNoticeInTransaction(tx, {
      taskId: input.taskId,
      pendingInputId: notice.id,
      recipientAgentId: notice.targetAgentId,
      heads,
    });
  }
}

/** Discard can retract a notice after its materializer has already succeeded. */
export async function retractObsoleteMemoryConflictNotices(tx: Tx, taskId: string): Promise<void> {
  const notices = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        sql`${pendingAgentInputs.materialization} IS NOT NULL`,
      ),
    );
  for (const notice of notices) {
    if (notice.materialization)
      await obsoleteResolvedNoticeInTransaction(tx, {
        taskId,
        pendingInputId: notice.id,
        recipientAgentId: notice.targetAgentId,
        heads: notice.materialization.heads,
      });
  }
}

async function obsoleteResolvedNotice(
  db: AppDb,
  effect: TaskEffectRow,
  input: ArmInput,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update");
    await tx
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.id, input.recipientAgentId))
      .for("update");
    if (
      !effect.leaseToken ||
      (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken: effect.leaseToken }))
        .outcome !== "applied"
    )
      return false;
    return obsoleteResolvedNoticeInTransaction(tx, input, true, effect.id);
  });
}

export async function handleMemoryConflictMaterialize(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.memory_conflict_materialize.payloadSchema.parse(
    effect.payload,
  );
  if (!effect.leaseToken) return { outcome: "compensated", error: "materialization lease missing" };
  const [notice] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.id, payload.pendingInputId));
  if (!notice?.materialization) return { outcome: "succeeded" };
  if (
    await obsoleteResolvedNotice(db, effect, {
      taskId: effect.taskId,
      pendingInputId: payload.pendingInputId,
      recipientAgentId: payload.recipientAgentId,
      heads: payload.heads,
    })
  )
    return { outcome: "compensated", error: "memory conflict notice resolved by a human" };
  const [agent] = await db.select().from(agents).where(eq(agents.id, payload.recipientAgentId));
  if (!agent?.turnIncarnationId || !agent.runtimeId || agent.pid === null)
    return { outcome: "retryable", error: "memory conflict recipient runtime unavailable" };
  if (
    agent.turnIncarnationId !== payload.incarnationId ||
    agent.executionGeneration !== payload.executionGeneration
  ) {
    await ensureMemoryConflictMaterialized(
      db,
      notice.id,
      agent.id,
      agent.turnIncarnationId,
      agent.executionGeneration,
    );
    return {
      outcome: "compensated",
      error: "materialization rebound to current recipient incarnation",
    };
  }
  if (notice.materialization.status === "materialized") return { outcome: "succeeded" };
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .innerJoin(tasks, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, effect.taskId));
  if (!project) return { outcome: "compensated", error: "materialization task missing" };
  const witness: Witness = {
    ...payload,
    taskId: effect.taskId,
    effectId: effect.id,
    leaseToken: effect.leaseToken,
    batchHeads: [],
  };
  try {
    await db.transaction(async (tx) => {
      const locked = await lockWitness(tx, witness);
      await tx
        .update(pendingAgentInputs)
        .set({
          materialization: {
            ...locked.materialization,
            attempts: locked.materialization.attempts + 1,
            lastError: null,
          },
        })
        .where(eq(pendingAgentInputs.id, notice.id));
    });
    const rows =
      payload.heads.length === 0
        ? []
        : await db
            .select()
            .from(memoryStages)
            .where(
              inArray(
                memoryStages.id,
                payload.heads.map((h) => h.stageId),
              ),
            );
    const [recipient] = await db
      .select({ kind: tasks.kind, validator: roles.isValidator })
      .from(tasks)
      .innerJoin(roles, eq(roles.id, agent.roleId))
      .where(eq(tasks.id, agent.taskId));
    const bit = (await loadAgentManagerAuthority(db, agent.id))
      ? 4
      : recipient?.validator
        ? 8
        : agent.wireName === "coordinator"
          ? 2
          : 1;
    for (const row of rows) {
      if (!(await canDiscloseMemoryStage(db, row.id, bit))) {
        await db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, effect.taskId))
            .for(TASK_ROW_LOCK);
          await handOffRestrictedMemoryRepair(tx, effect.taskId);
        });
        return { outcome: "retryable", error: "Manager repair required" };
      }
    }
    const eligible = payload.heads.flatMap((head) => {
      const row = rows.find(
        (candidate) =>
          candidate.id === head.stageId &&
          candidate.revision === head.revision &&
          candidate.status === "conflict",
      );
      return row && !notice.materialization?.ackedBatches.includes(headKey(head))
        ? [{ ...head, content: row.conflict?.markerContent ?? row.content }]
        : [];
    });
    const batches = batchMemoryConflictFiles({
      projectSlug: project.slug,
      agentId: agent.id,
      incarnationId: agent.turnIncarnationId,
      executionGeneration: agent.executionGeneration,
      heads: eligible,
    });
    for (const batch of batches) {
      const args = { ...witness, batchHeads: batch.heads };
      const policy = materializationDispatchPolicy.descriptor(args);
      const fence = Object.assign(
        async (dispatch: () => void) => {
          await db.transaction(async (tx) => {
            await lockWitnessForSend(tx, args);
            dispatch();
          });
        },
        { policy },
      );
      const ack = await sendRuntimeCommand(
        agent.runtimeId,
        writeAgentFilesCommand({
          agentId: String(agent.id),
          projectSlug: project.slug,
          expectedExecutionGeneration: agent.executionGeneration,
          expectedSpawnIncarnationId: agent.turnIncarnationId,
          files: batch.files,
        }),
        undefined,
        undefined,
        wireCommandId(
          effect.id,
          "memory",
          digest([notice.id, payload.heads, agent.turnIncarnationId, batch.heads]),
        ),
        undefined,
        fence,
      );
      const result = writeAgentFilesResultSchema.parse(ack.result);
      if (
        result.files.length !== batch.files.length ||
        result.files.some(
          (file, index) =>
            file.relativePath !== batch.files[index]?.relativePath ||
            !file.path.endsWith(`/agents/${String(agent.id)}/${file.relativePath}`),
        )
      )
        throw new Error("runtime returned unexpected memory conflict file paths");
      await db.transaction(async (tx) => {
        const locked = await lockWitness(tx, args);
        await tx
          .update(pendingAgentInputs)
          .set({
            materialization: {
              ...locked.materialization,
              ackedBatches: [
                ...new Set([...locked.materialization.ackedBatches, ...batch.heads.map(headKey)]),
              ],
            },
          })
          .where(eq(pendingAgentInputs.id, notice.id));
      });
    }
    await db.transaction(async (tx) => {
      const locked = await lockWitness(tx, witness);
      await tx
        .update(pendingAgentInputs)
        .set({
          materialization: { ...locked.materialization, status: "materialized", lastError: null },
        })
        .where(eq(pendingAgentInputs.id, notice.id));
      await armMemoryRetentionAfterPinRelease(tx, effect.taskId);
      await publishMaterializationChange(tx, effect.taskId);
    });
    await requestDispatch(db, agent.runtimeId);
    return { outcome: "succeeded" };
  } catch (error) {
    if (
      error instanceof AccountDeletionStartedError ||
      error instanceof ProjectDeletionStartedError
    )
      return { outcome: "compensated", error: error.code };
    const message =
      error instanceof Error ? error.message : "memory conflict materialization failed";
    await db.transaction(async (tx) => {
      await bestEffortInSavepoint(
        tx,
        "memory-conflict-materialization.record-failure",
        async (sp) => {
          const locked = await lockWitness(sp, witness);
          await sp
            .update(pendingAgentInputs)
            .set({
              materialization: { ...locked.materialization, lastError: message.slice(0, 1000) },
            })
            .where(eq(pendingAgentInputs.id, notice.id));
          await publishMaterializationChange(sp, effect.taskId);
        },
        {
          // An obsolete or deleted owner cannot record a diagnostic.
          isExpected: (error) =>
            error instanceof CommandNotDispatchedError ||
            error instanceof AccountDeletionStartedError ||
            error instanceof ProjectDeletionStartedError,
        },
      );
    });
    return { outcome: "retryable", error: message };
  }
}
