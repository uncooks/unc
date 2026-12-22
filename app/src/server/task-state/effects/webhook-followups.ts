import { isCurrentCiStatusRevision } from "@/lib/ci-status";
import type { AppDb } from "@/server/db/client";
import { artifacts, events, projects, tasks, webhookEffectStages } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { readTaskBinding } from "@/server/git/task-repository-metadata";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { sameForgeSource } from "@/server/git/source-authority";
import { publishMergeConflictNotice } from "@/server/integrations/forge/artifact-state";
import type { Tx } from "@/server/task-state/tx";
import { and, eq } from "drizzle-orm";
import type { TaskEffectRow } from "./claim";
import { EFFECT_INTENT_SPECS } from "./intents";
import type { EffectHandlerResult } from "./routing";
import { advanceWebhookEffectStage } from "./webhook-stages";

class MergeConflictVerificationPending extends Error {}

export async function handleWebhookMergeConflictNotice(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.webhook_merge_conflict_notice.payloadSchema.parse(
    effect.payload,
  );
  const [checkpoint] = await db
    .select()
    .from(webhookEffectStages)
    .where(eq(webhookEffectStages.effectId, effect.id));
  if (checkpoint?.stage === "followup_queued") return { outcome: "succeeded" };
  const [project] = await db.select().from(projects).where(eq(projects.id, payload.projectId));
  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, payload.artifactId), eq(artifacts.taskId, effect.taskId)));
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, effect.taskId), eq(tasks.projectId, payload.projectId)));
  const [event] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, payload.eventId), eq(events.taskId, effect.taskId)));
  const state = await readTaskLifecycleState(db, effect.taskId);
  const coordinator = await getCoordinatorAgentForTask(db, effect.taskId);
  const pin = task && (await readTaskBinding(db, task));
  const repository =
    pin?.kind === "pinned"
      ? {
          provider: pin.verifiedOwner.provider,
          repoUrl: pin.repoUrl,
          host: new URL(pin.verifiedOwner.forgeOrigin).host,
          forgeRepoId: pin.verifiedOwner.repositoryId,
        }
      : null;
  if (
    !project?.nudgeOnMergeConflict ||
    !payload.repository ||
    !sameForgeSource(payload.repository, repository) ||
    !artifact ||
    !authorizesPrArtifactRepository(artifact, payload.repository) ||
    !task ||
    !event ||
    !coordinator ||
    state?.phase === "closed" ||
    (artifact.refData.headSha ?? null) !== payload.headSha
  )
    return { outcome: "succeeded" };
  if (artifact.refData.merge_conflict === "checking")
    return { outcome: "waiting", reason: "merge conflict verification pending" };
  if (artifact.refData.merge_conflict !== "true") return { outcome: "succeeded" };
  try {
    await publishMergeConflictNotice(
      db,
      project,
      payload,
      { task, coordinator, artifact, event },
      {
        retryErrors: true,
        checkpoint: async (tx) => {
          await assertCiEffectHead(tx, effect, payload.artifactId, payload.headSha);
          const [current] = await tx
            .select()
            .from(artifacts)
            .where(eq(artifacts.id, payload.artifactId))
            .limit(1);
          if (current?.refData.merge_conflict === "checking")
            throw new MergeConflictVerificationPending();
          const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, effect.taskId));
          const currentPin = currentTask && (await readTaskBinding(tx, currentTask));
          if (
            currentPin?.kind !== "pinned" ||
            currentPin.ref.remoteId !== (pin?.kind === "pinned" ? pin.ref.remoteId : null) ||
            currentPin.baseBranch !== (pin?.kind === "pinned" ? pin.baseBranch : null) ||
            !current ||
            !payload.repository ||
            !authorizesPrArtifactRepository(current, payload.repository) ||
            current.refData.merge_conflict !== "true"
          )
            throw new Error("Merge conflict superseded");
          await advanceWebhookEffectStage(tx, effect, "followup_queued", {});
        },
      },
    );
  } catch (error) {
    if (!(error instanceof MergeConflictVerificationPending)) throw error;
    return { outcome: "waiting", reason: "merge conflict verification pending" };
  }
  return { outcome: "succeeded" };
}

/** Persisted completion effects are inert; per-head settlement owns CI decisions. */
export function handleWebhookCiCompletion(
  _db?: AppDb,
  _effect?: TaskEffectRow,
): Promise<EffectHandlerResult> {
  return Promise.resolve({ outcome: "succeeded" });
}

async function ciEffectHeadMatches(
  tx: Tx,
  effect: TaskEffectRow,
  artifactId: string,
  headSha: string | null,
  status?: { revision?: number; keys?: string[] },
): Promise<boolean> {
  const [artifact] = await tx
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, effect.taskId)))
    .for("update")
    .limit(1);
  const state = await readTaskLifecycleState(tx, effect.taskId);
  return Boolean(
    artifact &&
    state?.phase !== "closed" &&
    state?.cycle === effect.originCycle &&
    (artifact.refData.headSha ?? null) === headSha &&
    isCurrentCiStatusRevision(artifact.refData, status?.revision, status?.keys),
  );
}
async function assertCiEffectHead(
  tx: Tx,
  effect: TaskEffectRow,
  artifactId: string,
  headSha: string | null,
  status?: { revision?: number; keys?: string[] },
): Promise<void> {
  if (!(await ciEffectHeadMatches(tx, effect, artifactId, headSha, status)))
    throw new Error("CI effect head superseded");
}
