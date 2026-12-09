import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import type { JsonValue } from "@/lib/json-value";
import { loadPostmergeResultDocumentRepairForAttempt } from "./document-repair";
import {
  assertResultRepositoryMergeSatisfactionInTransaction,
  isRepositoryMergeSatisfactionRefusal,
} from "./repository-merge-satisfaction";
import { repositoryMergeSatisfactionSchema } from "./repository-merge-satisfaction-schema";
import { formatGoalDocumentPublicationRefusal } from "@/server/engine/messages/goal-documents";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  events,
  documents,
  documentProposals,
  goalDocumentHeads,
  members,
  projects,
  resultAttempts,
  resultReviews,
  taskEffects,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { lockGoalDocumentHeads } from "@/server/engine/goal-document-staging";
import {
  goalDocumentManifestEntrySchema,
  goalDocumentPublicationActorSchema,
  goalDocumentSelectedProposalId,
  resultDocumentApplicationActionId,
  type GoalDocumentManifestEntry,
  type GoalDocumentPublicationActor,
} from "./goal-document-publication-schema";
import type { ResultDocumentEffectAuthorityRef } from "./repository-merge-satisfaction";

export class GoalDocumentPublicationConflictError extends Error {
  constructor(
    readonly conflict: {
      taskId: string;
      resultId: string;
      attemptId: string;
      entry: GoalDocumentManifestEntry;
      currentRevisionId: string | null;
    },
  ) {
    super(formatGoalDocumentPublicationRefusal("drift"));
    this.name = "GoalDocumentPublicationConflictError";
  }
}

const frozenGoalPublicationSchema = z
  .object({
    acceptance: z.object({ commandId: z.string() }).loose().optional(),
    acceptanceRequestHash: z.string().optional(),
    repositoryMerge: repositoryMergeSatisfactionSchema.optional(),
    serverCompletion: z
      .object({ reviewId: z.string(), requestHash: z.string() })
      .loose()
      .optional(),
    projectId: z.string(),
    taskId: z.string(),
    resultId: z.string(),
    attemptId: z.string(),
    goalDocumentManifest: z.array(goalDocumentManifestEntrySchema),
    goalDocumentActor: goalDocumentPublicationActorSchema,
    proposalIds: z.array(z.string()),
    providerProposalIds: z.array(z.string()),
  })
  .loose();

/** Read-only discovery. The caller locks all candidate documents before verifying heads. */
export async function discoverGoalDocumentPublication(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string; acceptingUserId: string | null },
  observed?: { kind: string; cycle: number; effectPayload: JsonValue | null },
): Promise<{
  goalDocumentManifest: GoalDocumentManifestEntry[];
  goalDocumentActor?: GoalDocumentPublicationActor;
}> {
  const [effect] = observed
    ? [{ payload: observed.effectPayload }]
    : await db
        .select({ payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.target, input.attemptId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        )
        .limit(1);
  const frozen = frozenGoalPublicationSchema.safeParse(effect?.payload);
  if (frozen.success)
    return {
      goalDocumentManifest: frozen.data.goalDocumentManifest,
      goalDocumentActor: frozen.data.goalDocumentActor,
    };
  const owner = (
    observed
      ? [observed]
      : await db
          .select({ kind: tasks.kind, cycle: resultAttempts.cycle })
          .from(tasks)
          .innerJoin(
            resultAttempts,
            and(eq(resultAttempts.taskId, tasks.id), eq(resultAttempts.id, input.attemptId)),
          )
          .where(eq(tasks.id, input.taskId))
          .limit(1)
  ).at(0);
  if (owner?.kind !== "goal") return { goalDocumentManifest: [] };
  const heads = await db
    .select()
    .from(goalDocumentHeads)
    .where(
      and(eq(goalDocumentHeads.goalTaskId, input.taskId), eq(goalDocumentHeads.state, "pending")),
    )
    .orderBy(asc(goalDocumentHeads.documentId));
  if (!heads.length) return { goalDocumentManifest: [] };
  const [coordinator] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  if (!coordinator) throw new McpToolError(formatGoalDocumentPublicationRefusal("coordinator"));
  return {
    goalDocumentManifest: heads.map((head) => ({
      goalTaskId: input.taskId,
      headId: head.id,
      documentId: head.documentId,
      proposalId: head.proposalId,
      generation: head.generation,
    })),
    goalDocumentActor: {
      agentId: coordinator.id,
      cycle: owner.cycle,
      acceptingUserId: input.acceptingUserId,
    },
  };
}

/** Exact manifest capability; no child task/agent links participate in this check. */
export async function assertGoalDocumentPublicationManifest(
  tx: Tx,
  taskId: string,
  manifest: readonly GoalDocumentManifestEntry[],
  complete = true,
): Promise<void> {
  if (!manifest.length) return;
  if (
    new Set(manifest.map((e) => e.documentId)).size !== manifest.length ||
    manifest.some((e) => e.goalTaskId !== taskId)
  )
    throw new McpToolError(formatGoalDocumentPublicationRefusal("invalidManifest"));
  const heads = await lockGoalDocumentHeads(
    tx,
    taskId,
    manifest.map((e) => e.documentId),
  );
  const all = await tx
    .select({ id: goalDocumentHeads.id })
    .from(goalDocumentHeads)
    .where(and(eq(goalDocumentHeads.goalTaskId, taskId), eq(goalDocumentHeads.state, "pending")));
  if (
    (complete && all.length !== manifest.length) ||
    !manifest.every((entry) =>
      heads.some(
        (head) =>
          head.id === entry.headId &&
          head.documentId === entry.documentId &&
          head.proposalId === entry.proposalId &&
          head.generation === entry.generation,
      ),
    )
  )
    throw new McpToolError(formatGoalDocumentPublicationRefusal("changedManifest"));
}

/** The effect's accepting decision remains live independently of its execution agent's session. */
export async function assertGoalDocumentPublicationActor(
  tx: Tx,
  input: { taskId: string; attemptId: string; actor: GoalDocumentPublicationActor; lock?: boolean },
): Promise<{ agentId: number; executionGeneration: number }> {
  const query = tx
    .select({
      id: agents.id,
      generation: agents.executionGeneration,
      cycle: resultAttempts.cycle,
      kind: tasks.kind,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(
      resultAttempts,
      and(eq(resultAttempts.taskId, tasks.id), eq(resultAttempts.id, input.attemptId)),
    )
    .where(
      and(
        eq(agents.id, input.actor.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.wireName, "coordinator"),
      ),
    )
    .limit(1);
  const [owner] = input.lock ? await query.for("share", { of: agents }) : await query;
  if (owner?.kind !== "goal" || owner.cycle !== input.actor.cycle)
    throw new McpToolError(formatGoalDocumentPublicationRefusal("changedActor"));
  if (input.actor.acceptingUserId !== null) {
    const [member] = await tx
      .select({ id: members.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(
        members,
        and(
          eq(members.organizationId, projects.accountId),
          eq(members.userId, input.actor.acceptingUserId),
        ),
      )
      .where(eq(tasks.id, input.taskId))
      .limit(1);
    if (!member) throw new McpToolError(formatGoalDocumentPublicationRefusal("member"));
  }
  return { agentId: owner.id, executionGeneration: owner.generation };
}

/** Called under provider/task/document fences before a goal-owned provider send. */
export async function lockGoalDocumentPublicationEffect(
  tx: Tx,
  ref: ResultDocumentEffectAuthorityRef,
  cycle: number,
  agentId: number,
): Promise<boolean> {
  const lease = await lockActiveEffectLeaseForCommit(tx, {
    id: ref.effectId,
    leaseToken: ref.leaseToken,
  });
  if (
    lease.outcome !== "applied" ||
    lease.effect.effectKind !== "result_document_apply" ||
    lease.effect.taskId !== ref.taskId ||
    lease.effect.target !== ref.attemptId ||
    lease.effect.originCycle !== cycle
  )
    return false;
  const frozen = frozenGoalPublicationSchema.safeParse(lease.effect.payload);
  if (
    !frozen.success ||
    frozen.data.projectId !== ref.projectId ||
    frozen.data.taskId !== ref.taskId ||
    frozen.data.resultId !== ref.resultId ||
    frozen.data.attemptId !== ref.attemptId ||
    frozen.data.goalDocumentActor.agentId !== agentId ||
    frozen.data.goalDocumentActor.cycle !== cycle
  )
    return false;
  const entry = frozen.data.goalDocumentManifest.find(
    (e) => e.documentId === ref.documentId && goalDocumentSelectedProposalId(e) === ref.proposalId,
  );
  if (
    !entry ||
    ref.goalDocumentHeadId !== entry.headId ||
    ref.commandId !== resultDocumentApplicationActionId(ref.attemptId, ref.proposalId, entry) ||
    !frozen.data.providerProposalIds.includes(ref.proposalId) ||
    !frozen.data.proposalIds.includes(ref.proposalId)
  )
    return false;
  const [owner] = await tx
    .select({
      state: resultAttempts.state,
      resultState: taskResults.state,
      current: taskResults.currentAttemptId,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(
      and(
        eq(resultAttempts.taskId, ref.taskId),
        eq(resultAttempts.id, ref.attemptId),
        eq(resultAttempts.resultId, ref.resultId),
      ),
    )
    .limit(1);
  if (
    owner?.state !== "submitted" ||
    owner.resultState !== "open" ||
    owner.current !== ref.attemptId
  )
    return false;
  if (ref.acceptingUserId !== (frozen.data.goalDocumentActor.acceptingUserId ?? undefined))
    return false;
  const repositoryMerge = frozen.data.repositoryMerge;
  if (repositoryMerge) {
    const repair = await loadPostmergeResultDocumentRepairForAttempt(tx, {
      taskId: ref.taskId,
      attemptId: ref.attemptId,
    });
    const decision = await bestEffortInSavepoint(
      tx,
      "goal-document.repository-merge-satisfaction",
      (sp) =>
        assertResultRepositoryMergeSatisfactionInTransaction(sp, {
          projectId: ref.projectId,
          taskId: ref.taskId,
          resultId: ref.resultId,
          attemptId: ref.attemptId,
          satisfaction: repositoryMerge,
          ...(repair
            ? {
                satisfactionOwner: {
                  resultId: repair.sourceResultId,
                  attemptId: repair.sourceAttemptId,
                },
              }
            : {}),
        }),
      { isExpected: isRepositoryMergeSatisfactionRefusal },
    );
    if (!decision.ok) return false;
    if (
      !frozen.data.acceptance &&
      !frozen.data.serverCompletion &&
      decision.value.decidedByUserId !== frozen.data.goalDocumentActor.acceptingUserId
    )
      return false;
  }
  if (frozen.data.acceptance || frozen.data.serverCompletion || !frozen.data.repositoryMerge) {
    const decisionId = frozen.data.serverCompletion?.reviewId;
    const decisionHash =
      frozen.data.acceptanceRequestHash ?? frozen.data.serverCompletion?.requestHash;
    if (!decisionId && !frozen.data.acceptance) return false;
    const [decision] = await tx
      .select({ id: resultReviews.id })
      .from(resultReviews)
      .where(
        and(
          eq(resultReviews.taskId, ref.taskId),
          eq(resultReviews.resultId, ref.resultId),
          eq(resultReviews.attemptId, ref.attemptId),
          eq(resultReviews.state, "pending"),
          decisionId ? eq(resultReviews.id, decisionId) : undefined,
          frozen.data.acceptance
            ? eq(resultReviews.commandId, frozen.data.acceptance.commandId)
            : undefined,
          decisionHash ? eq(resultReviews.requestHash, decisionHash) : undefined,
          frozen.data.goalDocumentActor.acceptingUserId
            ? eq(resultReviews.actorUserId, frozen.data.goalDocumentActor.acceptingUserId)
            : isNull(resultReviews.actorUserId),
        ),
      )
      .limit(1);
    if (!decision) return false;
  }

  await tx
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, ref.documentId))
    .for("share");
  await assertGoalDocumentPublicationManifest(tx, ref.taskId, [entry], false);
  await assertGoalDocumentPublicationActor(tx, {
    taskId: ref.taskId,
    attemptId: ref.attemptId,
    actor: frozen.data.goalDocumentActor,
  });
  const [proposal] = await tx
    .select({ id: documentProposals.id })
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.id, ref.proposalId),
        eq(documentProposals.documentId, ref.documentId),
        inArray(documentProposals.state, ["staged", "pending"]),
      ),
    )
    .limit(1);
  return proposal !== undefined;
}

/** Snapshot provenance is retained on the owning goal, independently of child retention. */
export async function goalDocumentPublicationAttribution(
  db: AppDb | Tx,
  proposal: { id: string; documentId: string; createdByAgentWireName: string },
  document: { sourceTaskNumber: number | null; sourceTaskTitle: string | null },
) {
  const [fact] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.eventType, "GoalDocumentProposalStaged"),
        sql`${events.payload}->>'documentId' = ${proposal.documentId}`,
        sql`${events.payload}->>'proposalId' = ${proposal.id}`,
      ),
    )
    .limit(1);
  const source =
    fact?.payload.type === "GoalDocumentProposalStaged" ? fact.payload.sourceTask : undefined;
  return {
    creatorWireName: source?.creatorWireName ?? proposal.createdByAgentWireName,
    sourceTaskNumber: source?.number ?? document.sourceTaskNumber,
    sourceTaskTitle: source?.title ?? document.sourceTaskTitle,
  };
}
