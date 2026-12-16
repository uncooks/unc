import { and, eq, like } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import { artifacts, integrationSubjects, tasks } from "@/server/db/schema";
import type { RepoProject } from "@/server/engine/repo";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import {
  freezeProviderTerminalRepository,
  ingestProviderTerminalEvent,
} from "@/server/engine/results/provider-terminal";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import * as core from "@/server/integrations/forge/artifact-state";
import type { WebhookCoreResult } from "@/server/integrations/forge/state-result";
import type { Tx } from "@/server/task-state/tx";

/** Exercise live transaction cores with their real postcommit publisher. */
function stateCore<P>(
  apply: (tx: Tx, project: RepoProject, payload: P) => Promise<WebhookCoreResult>,
) {
  return async (project: RepoProject, payload: P) => {
    const db = getDb();
    const result = await db.transaction((tx) => apply(tx, project, payload));
    await publishProjectWebhookResult(db, result);
  };
}
export const handleCheckStarted = stateCore(core.handleCheckStartedInTransaction);
export const handleCheckCleared = stateCore(core.handleCheckClearedInTransaction);
export const handleCheckCompleted = stateCore(core.handleCheckCompletedInTransaction);
export const handleGitHubJobProgress = stateCore(core.handleGithubProgressInTransaction);
export const handleGitLabJobProgress = stateCore(core.handleGitlabProgressInTransaction);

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
  project: RepoProject,
  payload: core.MergeConflictEventPayload,
  status: MergeArgs[3],
) {
  const db = getDb();
  const [row] = await db
    .select({ artifact: artifacts })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(
      and(
        eq(tasks.projectId, project.id),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, payload.prNumber),
      ),
    );
  if (row) await applyMergeabilityStatus(db, project, row.artifact, status, payload);
}
export const handleMergeConflictEvent = (
  project: RepoProject,
  payload: core.MergeConflictEventPayload,
) => mergeabilityCore(project, payload, "conflict");
export const handleMergeConflictResolved = (project: RepoProject, payload: { prNumber: number }) =>
  mergeabilityCore(project, { ...payload, targetBranch: "" }, "mergeable");
export const handleMergeabilityChecking = (
  project: RepoProject,
  payload: { prNumber: number; targetBranch: string },
) => mergeabilityCore(project, payload, "checking");

/** Terminal-core fixture: provider admission and replay assertions use the production terminal root. */
export async function applyProviderPrTerminal(
  project: RepoProject,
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
  if ((payload.action !== "merged" && payload.action !== "closed") || !project.gitProvider) return;
  const db = getDb();
  const repository = await db.transaction((tx) =>
    freezeProviderTerminalRepository(tx, project.id, project),
  );
  await ingestProviderTerminalEvent(db, {
    repository,
    projectId: project.id,
    provider: project.gitProvider,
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
