import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { collectMemoryChangesPublication } from "@/server/engine/memory/stage-publication";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  memories,
  memoryKinds,
  memoryStages,
  memoryChangelog,
  tasks,
  taskEffects,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";

/**
 * Four durable states make both the sidebar and historical diff drawers
 * inspectable. Each state stages its own memory, so each is its own sidebar row.
 */
export async function seedMemoryStageFixtures(
  db: AppDb,
  projectId: string,
  taskId: string,
  options: { kindId?: string } = {},
): Promise<void> {
  const rows = await db
    .select({ memory: memories, kindName: memoryKinds.name })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      and(
        eq(memories.projectId, projectId),
        options.kindId === undefined ? undefined : eq(memories.kindId, options.kindId),
      ),
    )
    .orderBy(asc(memories.seq));
  const statuses = ["pending", "conflict", "applied", "discarded"] as const;
  const editable = rows
    .filter((row) => row.kindName !== UNC_KIND_NAME)
    .map((row) => row.memory)
    .slice(0, statuses.length);
  if (editable.length < statuses.length)
    throw new Error("Memory stage fixtures need four editable memories");
  for (const [index, status] of statuses.entries()) {
    const row = editable[index];
    const target = editable[(index + 1) % statuses.length];
    if (!row || !target) throw new Error("Memory stage fixture memory missing");
    const id = ulid();
    const content = `${row.content}\n\nKeep deployment credentials in the runtime secret store. See [related memory](memory://${String(target.seq)}).`;
    const snapshot = {
      description: row.description,
      content: row.content,
      kindId: row.kindId,
      visibility: row.visibility,
      version: String(row.version),
    };
    await db.transaction(async (tx) => {
      await tx.insert(memoryStages).values({
        id,
        projectId,
        ownerTaskId: taskId,
        cycle: 1,
        memoryId: row.id,
        seq: row.seq,
        op: "update",
        status,
        revision: 1,
        baseKind: "shared",
        baseVersion: row.version,
        baseDescription: row.description,
        baseContent: row.content,
        baseKindId: row.kindId,
        baseVisibility: row.visibility,
        description: row.description,
        content,
        kindId: row.kindId,
        visibility: row.visibility,
        conflict:
          status === "conflict"
            ? {
                base: snapshot,
                current: {
                  ...snapshot,
                  content: `${row.content}\nCurrent destination notes.`,
                  version: "2",
                },
                proposed: { ...snapshot, content, version: `s${id}.1` },
                categories: ["content"],
                markerContent: `<<<<<<< current\n${row.content}\nCurrent destination notes.\n=======\n${content}\n>>>>>>> proposed`,
              }
            : null,
        ...(status === "applied"
          ? {
              appliedBaseDescription: row.description,
              appliedBaseContent: "Deployment credentials belong in source configuration.",
              appliedBaseKindId: row.kindId,
              appliedBaseVisibility: row.visibility,
              appliedDescription: row.description,
              appliedContent: row.content,
              appliedKindId: row.kindId,
              appliedVisibility: row.visibility,
              appliedVersion: String(row.version),
              settleReason: "applied",
              settledAt: new Date(),
            }
          : {}),
        ...(status === "discarded" ? { settleReason: "cancelled", settledAt: new Date() } : {}),
      });
      await tx.insert(memoryChangelog).values({
        id: ulid(),
        projectId,
        seq: row.seq,
        memoryId: row.id,
        stageId: id,
        taskId,
        status: status === "conflict" ? "pending" : status,
        action: "memory-updated",
        rationale: `Seeded ${status} memory change ${String(index + 1)}`,
        diff: { type: "memory", content: { old: row.content, new: content } },
      });
    });
  }
}

/** Frozen fixture effects remain leased so the real dispatcher cannot consume the UI snapshot. */
export async function seedMemoryApplicationFixture(
  db: AppDb,
  projectId: string,
  taskId: string,
  phase: "applying" | "applied" | "waiting",
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  await db.transaction((tx) =>
    boundary.mutateInTransaction(tx, taskId, async (tx) => {
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
        .for("no key update");
      if (!task) throw new Error("Memory fixture task not found");
      const target = phase === "waiting" ? "memory-ui-waiting-fixture" : "memory-ui-fixture";
      const [existing] = await tx
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.target, target)));
      if (phase === "applied") {
        if (!existing) throw new Error("Applying fixture missing");
        const stages = await tx
          .select()
          .from(memoryStages)
          .where(and(eq(memoryStages.ownerTaskId, taskId), eq(memoryStages.status, "pending")));
        for (const stage of stages) {
          await tx
            .update(memoryStages)
            .set({
              status: "applied",
              appliedBaseDescription: stage.baseDescription,
              appliedBaseContent: stage.baseContent,
              appliedBaseKindId: stage.baseKindId,
              appliedBaseVisibility: stage.baseVisibility,
              appliedDescription: stage.description,
              appliedContent: stage.content,
              appliedKindId: stage.kindId,
              appliedVisibility: stage.visibility,
              appliedVersion: "2",
              settleReason: "applied",
              settledAt: new Date(),
            })
            .where(eq(memoryStages.id, stage.id));
          await tx
            .update(memoryChangelog)
            .set({ status: "applied" })
            .where(eq(memoryChangelog.stageId, stage.id));
        }
        await tx
          .update(taskEffects)
          .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
          .where(eq(taskEffects.id, existing.id));
      } else {
        const status = phase === "waiting" ? "conflict" : "pending";
        const stages = await tx
          .select()
          .from(memoryStages)
          .where(and(eq(memoryStages.ownerTaskId, taskId), eq(memoryStages.status, status)));
        if (stages.length === 0) throw new Error("Memory stage fixture missing");
        const payload =
          phase === "waiting"
            ? {
                projectId,
                notice: {
                  variant: "completion",
                  resultAttemptId: target,
                  heads: stages.map((stage) => ({
                    stageId: stage.id,
                    revision: stage.revision,
                    seq: stage.seq,
                  })),
                  seqs: stages.map((stage) => ({
                    seq: stage.seq,
                    categories: ["content"],
                    path: `memory/${String(stage.seq)}.md`,
                  })),
                },
              }
            : {
                projectId,
                taskId,
                resultId: target,
                attemptId: target,
                proposalIds: [],
                providerProposalIds: [],
                repositoryMergeRequired: false,
                startedEventId: target,
                memory: {
                  ownerTaskId: taskId,
                  destination: "shared",
                  manifest: stages.map((stage) => ({
                    stageId: stage.id,
                    revision: stage.revision,
                  })),
                },
              };
        if (!existing)
          await tx.insert(taskEffects).values({
            id: ulid(),
            taskId,
            target,
            effectKind: phase === "waiting" ? "memory_repair_coordinator" : "result_document_apply",
            payload,
            state: "leased",
            leaseToken: ulid(),
            leaseExpiresAt: new Date(Date.now() + 86_400_000),
            originCycle: 1,
          });
      }
      collectMemoryChangesPublication(tx, projectId, [taskId]);
      return { value: undefined, sources: ["task_effects"] };
    }),
  );
}
