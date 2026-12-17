import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { demandArtifactCi } from "@/server/integrations/forge/ci-demand";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { cancelStaleRepositoryValidation } from "@/server/engine/result-validation-lifecycle";
import {
  invalidateChangedFrozenResultInputs,
  flushFrozenResultInvalidationPostcommit,
} from "@/server/engine/results/invalidation";

import { memoryArtifactReferences } from "@/lib/artifact-view";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { artifacts, projects, tasks } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  allocateProjectArtifactSerial,
  lockProjectArtifactSerial,
} from "@/server/artifacts/project-serial";
import {
  lockTaskCardRow,
  recordTaskCardUpsert,
  reserveTaskCardMutation,
  type ReservedTaskCardMutation,
} from "@/server/task-state/card-publication";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { parseCommitRefData } from "@/lib/commit-artifact";
import type { FrozenResultInvalidationPostcommitCollector } from "@/server/engine/results/invalidation";
import { parseUncRef } from "@/lib/unc-ref";

export { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type Db = AppDb | Tx;

export interface ArtifactInsertReservation {
  card: ReservedTaskCardMutation;
}

/** Lock the task and artifact serial, then register an opaque pending card intent. */
export async function reserveArtifactInsert(
  tx: Tx,
  target: { projectId: string; taskId: string },
): Promise<ArtifactInsertReservation> {
  const held = await lockTaskCardRow(tx, target);
  await lockProjectArtifactSerial(tx, target.projectId);
  const card = await reserveTaskCardMutation(tx, held, "artifact");
  return { card };
}

export async function insertArtifact(
  db: Db,
  values: Omit<typeof artifacts.$inferInsert, "projectId" | "seq">,
  options?: {
    reservation?: ArtifactInsertReservation;
    deferCardPublication?: boolean;
    stagedPr?: true;
    /**
     * Whether this row announces a NEW head for the worktree (default true).
     *
     * A Result publication's `branch-pushed` row does not: the sha it carries
     * already exists as a `commit` artifact and already ran the head-advance
     * hook when that row was written. All this one records is that an
     * already-announced head reached origin, which is a fact about the remote.
     * Left at the default it would be the newest row by `created_at`, which is
     * how `latestRepositoryHead` picks a head, so a publication landing late
     * would present a STALE sha as the current head and cancel the running
     * validation of a newer one.
     */
    repositoryHeadAdvance?: boolean;
    resultInvalidationPostcommit?: FrozenResultInvalidationPostcommitCollector;
  },
) {
  values = memoryArtifactReferences(values);
  if (values.type === "pr" || values.type === "branch-pushed")
    forgeSourceSchema.parse(values.refData.repository);
  const callerOwnsTransaction = !("$client" in db);
  const resultInvalidationPostcommit =
    options?.resultInvalidationPostcommit ?? (callerOwnsTransaction ? undefined : []);
  const insert = async (tx: Tx) => {
    let reservation = options?.reservation;
    if (!reservation) {
      if (callerOwnsTransaction) {
        throw new Error("transactional artifact insertion requires an ownership reservation");
      }
      const [task] = await tx
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, values.taskId))
        .limit(1);
      if (!task) throw new McpToolError("artifact task not found");
      reservation = await reserveArtifactInsert(tx, {
        projectId: task.projectId,
        taskId: values.taskId,
      });
    }
    if (values.type === "pr") await beforeTagOwnerChange(tx, [values.taskId]);
    const allocation = await allocateProjectArtifactSerial(tx, values.taskId);
    const [row] = await tx
      .insert(artifacts)
      .values({
        ...values,
        projectId: allocation.projectId,
        seq: allocation.seq,
      })
      .returning();
    if (!row) throw new McpToolError("artifact insert failed");
    if (row.type === "pr" && !options?.stagedPr) await demandArtifactCi(tx, row.id);
    const invalidatedFrozenResult = await invalidateChangedFrozenResultInputs(tx, {
      taskId: values.taskId,
      cardReservation: reservation.card,
      postcommit: resultInvalidationPostcommit,
      postcommitSlices: ["artifacts"],
    });
    if (
      options?.repositoryHeadAdvance !== false &&
      (row.type === "commit" || row.type === "branch-pushed")
    ) {
      const headSha = parseCommitRefData(row.refData)?.sha;
      if (headSha) {
        await cancelStaleRepositoryValidation(tx, {
          taskId: values.taskId,
          currentHeadSha: headSha,
        });
      }
    }
    if (!options?.deferCardPublication) await recordTaskCardUpsert(tx, reservation.card);
    await armTaskDueWork(tx, values.taskId, { taskRowArmed: !options?.deferCardPublication });
    return { row, invalidatedFrozenResult };
  };

  if (!("$client" in db)) {
    const result = await insert(db);
    return result.row;
  }
  const { row, invalidatedFrozenResult } = await db.transaction(insert);
  if (invalidatedFrozenResult) {
    await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit ?? []);
  } else {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: values.taskId,
      projectId: row.projectId ?? undefined,
      signals: [{ tag: "taskChanged" }],
      slices: ["artifacts"],
    });
  }
  return row;
}

/** Resolve a canonical artifact ref only when its artifact belongs to this task. */
export async function resolveOwnedArtifactRef(db: Db, taskId: string, value: string) {
  const ref = parseUncRef(value.trim());
  if (ref?.kind !== "artifact") return null;
  const [artifact] = await db
    .select()
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.projectId, tasks.projectId),
        eq(projects.slug, ref.projectSlug),
        eq(artifacts.seq, ref.artifactSequence),
      ),
    )
    .limit(1);
  return artifact ? memoryArtifactReferences(artifact.artifacts) : null;
}

export interface PresentedArtifactOwner {
  presentId: string;
  taskId: string;
  agentId: number;
}

/** The committed artifact a `present_file` call produced, read from durable state. */
export async function findPresentedArtifact(
  db: Db,
  owner: PresentedArtifactOwner,
): Promise<{ id: string; seq: number } | null> {
  const [row] = await db
    .select({ id: artifacts.id, seq: artifacts.seq })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.presentId, owner.presentId),
        eq(artifacts.taskId, owner.taskId),
        eq(artifacts.agentId, owner.agentId),
        sql`${artifacts.seq} IS NOT NULL`,
      ),
    )
    .limit(1);
  return row?.seq == null ? null : { id: row.id, seq: row.seq };
}
