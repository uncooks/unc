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
