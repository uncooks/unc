import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { AppDb } from "@/server/db/client";
import {
  forgeSelfOperations,
  resultAttemptPublications,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";

/** Seed the immutable PR journal, effect checkpoint, and designation of an already published Result. */
export async function seedCompletedResultPublication(
  db: AppDb,
  designation: Omit<typeof resultAttemptPublications.$inferInsert, "publicationCommandId">,
) {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, designation.taskId));
    if (!task) throw new Error("Missing publication fixture task");
    const pin = await readTaskExecutionRepository(tx, task);
    if (pin.kind !== "pinned") throw new Error("Missing publication fixture repository");
    const [effect] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, task.id),
          eq(taskEffects.target, designation.attemptId),
          eq(taskEffects.effectKind, "result_publish"),
        ),
      );
    if (!effect) throw new Error("Missing publication fixture effect");
    const payload = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
    const at = (designation.createdAt ?? new Date()).toISOString();
    const key = randomUUID();
    await tx.insert(forgeSelfOperations).values({
      id: key,
      taskId: task.id,
      accountId: pin.ref.accountId,
      provider: pin.verifiedOwner.provider,
      host: new URL(pin.repoUrl).host,
      repoId: pin.verifiedOwner.repositoryId,
      kind: "pr_adopt",
      ownerKey: "pinned-pr-v1:adopt:" + key,
      target: designation.headBranch,
      prEvidence: {
        projectId: task.projectId,
        cycle: effect.originCycle,
        repoUrl: pin.repoUrl,
        baseBranch: designation.baseBranch,
        headBranch: designation.headBranch,
        deadlineAt: at,
        completedAt: at,
        request: {
          id: designation.providerPullRequestId,
          number: designation.providerPullRequestNumber,
          url: designation.providerPullRequestUrl,
          sourceRepositoryId: pin.verifiedOwner.repositoryId,
          targetRepositoryId: pin.verifiedOwner.repositoryId,
        },
      },
    });
    await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        leaseToken: null,
        leaseExpiresAt: null,
        resultPublishStage: "finalize",
        resultPublishProviderPullRequestId: designation.providerPullRequestId,
        resultPublishProviderPullRequestNumber: designation.providerPullRequestNumber,
        resultPublishProviderPullRequestUrl: designation.providerPullRequestUrl,
      })
      .where(eq(taskEffects.id, effect.id));
    await tx.insert(resultAttemptPublications).values({
      ...designation,
      publicationCommandId: payload.publicationCommandId,
    });
  });
}
