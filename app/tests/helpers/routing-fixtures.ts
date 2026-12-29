import type { Tx } from "@/server/task-state/tx";
import { scopedKey, type RoutingTask } from "@/server/integrations/routing/registry";
import type { PendingRootMarker } from "@/server/integrations/routing/pending-root";
import type { AppDb } from "@/server/db/client";
import type { DecisionGroupPolicy, IntegrationActor } from "@/server/db/json-types";
import {
  integrationInboxDeliveries,
  projectLoopRevisions,
  taskSubscriptions,
} from "@/server/db/schema";
import { or, eq } from "drizzle-orm";
import { createIntegrationMailboxJob } from "@/server/integrations/routing/mailbox";
import { executeDueWorkItem } from "@/server/scheduler/due-work";

export const DEFAULT_DECISION_GROUP_POLICY: DecisionGroupPolicy = {
  durationMs: 24 * 60 * 60 * 1000,
  expiry: "fixed",
  maxMessages: 100,
  maxBytes: 1_000_000,
};

export async function runMailboxJobPass(
  taskId: string,
  db: AppDb,
  { limit = 1 }: { limit?: number } = {},
): Promise<void> {
  const job = createIntegrationMailboxJob(db);
  const claims = await job.claim(db, { limit });
  const entry = claims.find((claim) => claim.taskId === taskId);
  try {
    if (!entry) {
      if (claims.length === limit)
        throw new Error("fixture's mailbox head is outside the claim batch");
      return;
    }
    let failure: Error | undefined;
    await executeDueWorkItem(job, entry, (error) => {
      failure = error;
    });
    if (failure) throw failure;
  } finally {
    // Shared fixtures can leave unrelated eligible tasks. Return those leases via
    // the job's late-release path without running any of their inputs.
    const releases = claims
      .filter((claim) => claim !== entry)
      .flatMap((claim) => {
        if (!job.release) throw new Error("mailbox job needs a late-release handler");
        return job.release(claim);
      });
    if (releases.length)
      await db.transaction(async (tx) => {
        for (const release of releases) await release(tx);
      });
  }
}

/** Seed the activation checkpoint consumed by the ordinary delivery job. */
export async function seedLegacyDecisionActivation(
  db: AppDb,
  rootId: string,
  selection: { taskId: string } | { newFromLoopId: string },
  actor: IntegrationActor,
): Promise<string[]> {
  const d = integrationInboxDeliveries;
  const members = await db
    .select()
    .from(d)
    .where(or(eq(d.id, rootId), eq(d.decisionGroupId, rootId)));
  const active = members
    .filter(
      (member) =>
        member.status === "awaiting_decision" && member.reason !== "deleted_before_decision",
    )
    .sort((a, b) => a.admittedAt.getTime() - b.admittedAt.getTime());
  const leader = active.find((member) => member.id === rootId) ?? active[0];
  if (!leader) throw new Error("decision fixture needs a live member");
  const now = new Date();
  const decisionActivation = { selection, actor, leaderId: leader.id };
  await db.transaction(async (tx) => {
    for (const member of active)
      await tx
        .update(d)
        .set({
          status: "pending",
          decisionActivatedAt: now,
          decisionActivation,
          dueAt: now,
          claimToken: null,
          claimUntil: null,
        })
        .where(eq(d.id, member.id));
    if (!active.some((member) => member.id === rootId))
      await tx
        .update(d)
        .set({
          status: "settled",
          settledAt: now,
          dueAt: null,
          decisionActivatedAt: now,
          decisionActivation,
        })
        .where(eq(d.id, rootId));
  });
  return [
    leader.id,
    ...active.filter((member) => member.id !== leader.id).map((member) => member.id),
  ];
}

/** Seed an outstanding provider root so its confirmation and reply routing can be exercised. */
export async function seedLegacyPendingRoot(
  tx: Tx,
  owner: RoutingTask,
  input: PendingRootMarker & { eventTypes: string[] },
) {
  if (!owner.loopRevisionId) throw new Error("pending-root fixture requires a loop revision");
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, owner.loopRevisionId));
  if (!revision) throw new Error("pending-root fixture requires a loop revision");
  const { connection, marker, eventTypes } = input;
  const [claim] = await tx
    .insert(taskSubscriptions)
    .values({
      accountId: connection.accountId,
      projectId: owner.projectId,
      taskId: owner.id,
      loopId: revision.loopId,
      loopRevisionId: revision.id,
      triggerProvider: connection.provider,
      triggerConnectionKey: connection.connectionKey,
      triggerEventTypes: eventTypes,
      purpose: "continuation",
      followupRow: "replies",
      keyScope: scopedKey(connection, "pending-root", marker),
      key: marker,
      status: "pending_root",
      channelId: input.channelId,
      acceptance: { eventTypes, pendingRootMarker: marker },
    })
    .returning();
  if (!claim) throw new Error("could not seed pending-root fixture");
  return claim;
}
