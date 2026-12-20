import { and, eq, like } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import { artifacts, integrationSubjects, projects, tasks } from "@/server/db/schema";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { ingestProviderTerminalEvent } from "@/server/engine/results/provider-terminal";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import {
  readTaskRepositoryIdentity,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import * as core from "@/server/integrations/forge/artifact-state";
import type { WebhookCoreResult } from "@/server/integrations/forge/state-result";
import type { Tx } from "@/server/task-state/tx";

type Project = Pick<typeof projects.$inferSelect, "id">;

/** Load the one pinned PR artifact that can be the source of the test event. */
async function exactTarget(
  tx: Tx,
  project: Project,
  payload: { prNumber?: number; headSha?: string | null },
) {
  if (!payload.prNumber) return null;
  const rows = await tx
    .select({ exactArtifact: artifacts, task: tasks, project: projects })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.id, project.id),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, payload.prNumber),
      ),
    );
  const eligible = [];
  for (const row of rows) {
    if (payload.headSha && row.exactArtifact.refData.headSha !== payload.headSha) continue;
    try {
      const { repoUrl, verifiedOwner } = await readTaskRepositoryIdentity(
        tx,
        row.task,
        row.project,
      );
      const source = {
        provider: verifiedOwner.provider,
        host: new URL(verifiedOwner.forgeOrigin).host,
        forgeRepoId: verifiedOwner.repositoryId,
        repoUrl,
      };
      if (authorizesPrArtifactRepository(row.exactArtifact, source))
        eligible.push({ ...row, source });
    } catch (error) {
      if (!(error instanceof TaskRepositoryUnavailable)) throw error;
    }
  }
  return eligible.length === 1 ? eligible[0] : null;
}

/** Exercise the exact transaction cores with their real postcommit publisher. */
function stateCore<P extends { prNumber?: number; headSha?: string | null }>(
  apply: (tx: Tx, target: core.ExactCheckTarget, payload: P) => Promise<WebhookCoreResult>,
) {
  return async (project: Project | core.ExactCheckTarget, payload: P) => {
    const db = getDb();
    const result = await db.transaction(async (tx) => {
      const target = "exactArtifact" in project ? project : await exactTarget(tx, project, payload);
      return target ? apply(tx, target, payload) : null;
    });
    if (result) await publishProjectWebhookResult(db, result);
  };
}
export const handleCheckStarted = stateCore(core.handleCheckStartedInTransaction);
export const handleCheckCleared = stateCore(core.handleCheckClearedInTransaction);
export const handleCheckCompleted = stateCore(core.handleCheckCompletedInTransaction);

type MergeArgs = Parameters<typeof core.applyMergeabilityStatusInTransaction>;
export async function applyMergeabilityStatus(
  db: AppDb,
  project: MergeArgs[1],
  artifact: MergeArgs[2],
  status: MergeArgs[3],
  payload: MergeArgs[4],
  claim?: MergeArgs[5],
) {
  const result = await db.transaction((tx) =>
    core.applyMergeabilityStatusInTransaction(
      tx,
      project,
      artifact,
      status,
      payload,
      claim,
      productionTaskEntityMutationBoundary(db),
    ),
  );
  await publishProjectWebhookResult(db, result);
  return result.outcome;
}
async function mergeabilityCore(
  project: Project,
  payload: core.MergeConflictEventPayload,
  status: MergeArgs[3],
) {
  const db = getDb();
  const result = await db.transaction(async (tx) => {
    const target = await exactTarget(tx, project, payload);
    if (!target) return null;
    return core.applyMergeabilityStatusInTransaction(
      tx,
      {
        ...target.project,
        gitProvider: target.source.provider,
        repoUrl: target.source.repoUrl,
        forgeRepoId: target.source.forgeRepoId,
      },
      target.exactArtifact,
      status,
      payload,
      undefined,
      productionTaskEntityMutationBoundary(db),
    );
  });
  if (result) await publishProjectWebhookResult(db, result);
}
export const handleMergeConflictEvent = (
  project: Project,
  payload: core.MergeConflictEventPayload,
) => mergeabilityCore(project, payload, "conflict");
export const handleMergeConflictResolved = (project: Project, payload: { prNumber: number }) =>
  mergeabilityCore(project, { ...payload, targetBranch: "" }, "mergeable");

/** Terminal-core fixture: provider admission and replay assertions use the production terminal root. */
export async function applyProviderPrTerminal(
  project: Project,
  payload: {
    prNumber: number;
    action: string;
    prUrl?: string;
    deliveryId: string;
    payloadHash: string;
    providerPullRequestId: string;
    headBranch: string;
    terminalHeadSha: string;
    mergeCommitSha?: string | null;
    occurredAt: string;
  },
) {
  if (payload.action !== "merged" && payload.action !== "closed") return;
  const db = getDb();
  const target = await db.transaction((tx) => exactTarget(tx, project, payload));
  if (!target) return;
  const { host, forgeRepoId, provider } = target.source;
  await ingestProviderTerminalEvent(db, {
    repository: { host, forgeRepoId },
    projectId: project.id,
    provider,
    deliveryId: payload.deliveryId,
    payloadHash: payload.payloadHash,
    eventKind: payload.action === "merged" ? "pull_request_merged" : "pull_request_closed",
    eventPayload: {
      providerPullRequestId: payload.providerPullRequestId,
      number: payload.prNumber,
      headBranch: payload.headBranch,
      terminalHeadSha: payload.terminalHeadSha,
      mergeCommitSha: payload.mergeCommitSha ?? null,
      occurredAt: payload.occurredAt,
    },
  });
}

export function readStateFactSubjects(db: AppDb, projectId?: string) {
  return db
    .select()
    .from(integrationSubjects)
    .where(
      projectId
        ? eq(integrationSubjects.connectionKey, `project:${projectId}`)
        : like(integrationSubjects.connectionKey, "project:%"),
    );
}

export {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "@/server/integrations/forge/artifact-state";

/** Fill the resident entity before subscribing, as an open task view does. */
export async function observeCiView(
  db: AppDb,
  taskId: string,
  projectId: string,
  accountId: string,
  userId: string,
) {
  const { members } = await import("@/server/db/schema");
  const { registerUiTaskSubscriber } = await import("@/server/ui/hub");
  const { recomputeTaskEntityFields } = await import("@/server/task-state/entity-recompute");
  const { taskEntityChangeFrameSchema } = await import("@/lib/task-entity-frame");
  const { onTestFinished } = await import("vitest");
  const [member] = await db
    .select()
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)));
  if (!member) throw Error("missing member");
  const boundary = productionTaskEntityMutationBoundary(db);
  boundary.evict([taskId]);
  const initial = await boundary.settleFill(
    db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
    taskId,
  );
  const frames: import("@/lib/task-entity-frame").TaskEntityChangeFrame[] = [];
  const socket = {
    readyState: 1,
    send(data: string) {
      const frame = taskEntityChangeFrameSchema.safeParse(JSON.parse(data));
      if (frame.success) frames.push(frame.data);
    },
  };
  onTestFinished(
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Test socket implements only the outbound task channel.
    registerUiTaskSubscriber(taskId, socket as unknown as import("ws").WebSocket, "verbose", {
      membershipId: member.id,
      userId,
      projectId,
      accountId,
    }),
  );
  const fresh = () =>
    db.transaction(
      async (tx) =>
        (
          await recomputeTaskEntityFields(tx, taskId, {
            entityFields: ["ciOutcomeHandoff", "reviewChecksPending", "ciReportDueBy", "version"],
            internalFields: [],
          })
        )?.entity,
    );
  return { frames, initial: initial?.entity, fresh };
}
