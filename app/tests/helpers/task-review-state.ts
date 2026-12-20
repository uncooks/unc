import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskStates } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";

export interface DeliverableReviewFixtureResult {
  eligible: boolean;
  flippedToReview: boolean;
}

export async function ensureDeliverableReviewFixture(
  db: AppDb,
  taskId: string,
): Promise<DeliverableReviewFixtureResult> {
  const state = await resolveTaskState(db, taskId);
  if (state === null) return { eligible: false, flippedToReview: false };
  if (state.phase === "assess" && state.assessMode === "deliverable") {
    return { eligible: true, flippedToReview: false };
  }
  if (state.phase !== "execute") return { eligible: false, flippedToReview: false };
  const [projection] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!projection?.head) throw new Error("task lifecycle head missing");
  const lifecycle = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:deliverable-review:${taskId}:${projection.head}`,
      previousLifecycleEventId: projection.head,
      source: "runtime",
      payload: { type: "TaskAssessmentStarted", cycle: state.cycle, resultId: null },
    }),
  );
  return { eligible: true, flippedToReview: lifecycle.applied };
}

/** Fixture projection with an explicit matching authoritative API inventory. */
export async function seedVerifiedCi(
  db: import("@/server/db/client").AppDb,
  taskId: string,
  refData: import("@/server/db/json-types").ArtifactRefData,
): Promise<import("@/server/db/json-types").ArtifactRefData> {
  const { tasks, projects, forgeCiHeadStates } = await import("@/server/db/schema");
  const [task] = await db
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (!task) throw new Error("CI task missing");
  const { readTaskPinnedRepository } = await import("@/server/git/repository-conflict");
  const remote = await readTaskPinnedRepository(db, { ...task, taskId });
  if (!remote) return refData;
  const { prepareForgeRemoteAuthority } =
    await import("@/server/integrations/forge/remote-authority");
  const { ciReaderAuthority } = await import("@/server/integrations/forge/ci-pinned-owners");
  const selected = await prepareForgeRemoteAuthority(db, { ...task, remoteId: remote.id });
  if (!selected || !remote.forgeRepoId) throw new Error("Pinned CI reader authority missing");
  const authority = ciReaderAuthority({
    ...selected.anchor,
    projectId: task.projectId,
    remoteId: remote.id,
    forgeRepoId: remote.forgeRepoId,
  });
  const headSha =
    typeof refData.headSha === "string" ? refData.headSha.toLowerCase() : "a".repeat(40);
  const { deriveCiState, isCiAllGreen } = await import("@/lib/ci-status");
  const ci = deriveCiState(
    Object.fromEntries(Object.entries(refData).filter(([key]) => key !== "merge_conflict")),
  );
  const inventoryStatus = ci.hasRunning
    ? "pending"
    : ci.hasFailure
      ? "failed"
      : isCiAllGreen(ci)
        ? "passed"
        : "empty";
  await db
    .insert(forgeCiHeadStates)
    .values({
      accountId: task.accountId,
      provider: authority.provider,
      host: authority.repository.host,
      forgeRepoId: authority.repository.id,
      headSha,
      authority,
      projectIds: [task.projectId],
      inventoryStatus,
      coveredDemandRevision: 1,
      demandRevision: 1,
    })
    .onConflictDoUpdate({
      target: [
        forgeCiHeadStates.accountId,
        forgeCiHeadStates.provider,
        forgeCiHeadStates.host,
        forgeCiHeadStates.forgeRepoId,
        forgeCiHeadStates.headSha,
      ],
      set: { inventoryStatus, coveredDemandRevision: 1, demandRevision: 1 },
    });
  return {
    ...refData,
    headSha,
    repository: {
      provider: authority.provider,
      host: authority.repository.host,
      forgeRepoId: authority.repository.id,
    },
  };
}

/** Park a deliverable review dormant through the lifecycle projector, as the dormancy sweep does. */
export async function parkReviewDormantFixture(db: AppDb, taskId: string): Promise<void> {
  const review = await ensureDeliverableReviewFixture(db, taskId);
  if (!review.eligible) throw new Error("dormant review fixture needs an open task");
  const state = await resolveTaskState(db, taskId);
  const [projection] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state || !projection?.head) throw new Error("task lifecycle head missing");
  const parked = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:dormant-review:${taskId}:${projection.head}`,
      previousLifecycleEventId: projection.head,
      source: "runtime",
      payload: { type: "TaskBecameDormant", cycle: state.cycle, phase: "assess" },
    }),
  );
  if (!parked.applied) throw new Error("review did not park dormant");
}

/**
 * The CI outcome delivery admission opens for a failed head generation: its
 * receipt, inbox row and delivery, pointed at by the head's `outcomeDeliveryId`
 * unless `point` is false (a deploy-time row the backfill must find).
 */
export async function seedCiOutcomeDelivery(
  db: AppDb | Tx,
  input: {
    accountId: string;
    taskId: string;
    status?: "pending" | "settled";
    point?: boolean;
  },
): Promise<{ deliveryId: string; headId: string }> {
  const { forgeCiHeadStates, integrationInbox, integrationInboxDeliveries, integrationReceipts } =
    await import("@/server/db/schema");
  const { and } = await import("drizzle-orm");
  const [head] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.accountId, input.accountId));
  if (!head) throw new Error("CI head missing");
  const scope = {
    accountId: input.accountId,
    provider: head.provider,
    connectionKey: `forge:${head.host}`,
    occurrenceId: `ci-outcome:${head.host}:${head.forgeRepoId}:${head.headSha}:${String(head.generation)}`,
    payloadHash: "0".repeat(64),
  };
  const [receipt] = await db
    .insert(integrationReceipts)
    .values({ ...scope, taskId: input.taskId })
    .returning();
  if (!receipt) throw new Error("receipt missing");
  const actor = { providerUserId: "ci", isBot: true, machine: true };
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      ...scope,
      eventClass: "fresh",
      eventType: `${head.provider}.ci`,
      actor,
      envelope: {
        provider: head.provider,
        type: `${head.provider}.ci`,
        actor,
        subject: {},
        receivedAt: new Date().toISOString(),
      },
      payload: {},
      receivedAt: new Date(),
      accessTarget: { kind: "slack_installation", frozen: {} },
    })
    .returning();
  if (!inbox) throw new Error("inbox missing");
  const settled = input.status === "settled";
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: input.accountId,
      receiptId: receipt.id,
      status: settled ? "settled" : "pending",
      ...(settled ? { decision: "followup" as const, settledAt: new Date() } : {}),
    })
    .returning();
  if (!delivery) throw new Error("delivery missing");
  await db
    .update(forgeCiHeadStates)
    .set({
      lastOutcome: "failed",
      outcomeDeliveryId: input.point === false ? null : delivery.id,
    })
    .where(and(eq(forgeCiHeadStates.id, head.id)));
  return { deliveryId: delivery.id, headId: head.id };
}
