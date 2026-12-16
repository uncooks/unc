import {
  lockPinnedPublication,
  operationForCall,
  type PinnedFence,
} from "@/server/engine/results/pinned-publication-fence";
import { pinnedAction } from "@/server/engine/results/pinned-request";
import "./repository-failure-hooks";
import {
  repositoryScopeKey,
  externalCauseGate,
  withExternalCause,
  externalFailureFromError,
  recordExternalFailure,
  clearExternalFailureCause,
} from "@/server/external-failure";
import { freezeForgeProjectConnection } from "@/server/integrations/forge/authority";
import { projectRepoSelection } from "@/server/engine/repo";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";
import { and, eq } from "drizzle-orm";
import { gitReviewRequests, projects } from "@/server/db/schema";
import { RuntimeIoInTransactionError } from "@/server/db/transaction-scope";
import type { AppDb } from "@/server/db/client";
import type { GitActor } from "./credentials";
import type { CreatePullRequestResult } from "./provider-types";
import type { RuntimeGitProvider } from "./provider";
import { findLinkedForgeActor } from "./linked-user";
import { createGitProviderForProject, RuntimeRequiredError } from "./provider";
import { GitProviderRateLimitedError } from "./errors";

export interface PullRequestReadyInput {
  projectId: string;
  taskId: string;
  actor: GitActor;
  pullRequest: Pick<CreatePullRequestResult, "number"> & Partial<CreatePullRequestResult>;
  created: boolean;
  expectedRepository?: SourceRepositoryIdentity;
}

/** Review requests are independent of PR publication and claimed once across adoption and retries. */
export async function onPullRequestReady(db: AppDb, input: PullRequestReadyInput): Promise<void> {
  try {
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!project?.repoUrl || !project.gitProvider || !input.actor) return;
    const link = await findLinkedForgeActor(
      db,
      { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
      input.actor,
    );
    if (!link) return;
    const frozen = await freezeForgeProjectConnection(db, project);
    if (!frozen) return;
    const expectedRepository = input.expectedRepository ?? {
      repoUrl: project.repoUrl,
      provider: project.gitProvider,
      forgeRepoId: frozen.repository.id,
    };
    let provider: RuntimeGitProvider;
    try {
      provider = await createGitProviderForProject(db, {
        projectId: project.id,
        taskId: input.taskId,
        actor: null,
        expectedRepository,
        frozenForgeAuthority: frozen,
      });
      // Old runtimes never consume a claim or receive an unknown ProviderOp.
      await provider.admitRuntime();
    } catch (error) {
      const report = error instanceof Error ? externalFailureFromError(error) : undefined;
      if (report) await recordExternalFailure(db, report);
      throw error;
    }
    const claim = {
      projectId: project.id,
      repoUrl: project.repoUrl,
      prNumber: input.pullRequest.number,
      linkId: link.id,
    };
    const inserted = await db
      .insert(gitReviewRequests)
      .values(claim)
      .onConflictDoNothing()
      .returning();
    if (!inserted.length) return;
    const admission = await externalCauseGate(
      db,
      {
        accountId: project.accountId,
        system: project.gitProvider,
        scopeKey: repositoryScopeKey({
          provider: project.gitProvider,
          repoUrl: project.repoUrl,
          repoId: frozen.repository.id,
        }),
        credentialKey:
          frozen.config.via === "pat"
            ? `pat:${frozen.secretId}`
            : `${project.gitProvider === "github" ? "app" : "gitlab_bot"}:${frozen.config.integrationId}`,
        workKind: "forge_review_request:request_reviewers",
      },
      { projectId: project.id },
    );
    if (admission.blocked) {
      await db
        .delete(gitReviewRequests)
        .where(
          and(
            eq(gitReviewRequests.projectId, claim.projectId),
            eq(gitReviewRequests.repoUrl, claim.repoUrl),
            eq(gitReviewRequests.prNumber, claim.prNumber),
            eq(gitReviewRequests.linkId, claim.linkId),
          ),
        );
      return;
    }
    try {
      await withExternalCause(admission, () =>
        provider.requestReviewers({
          number: input.pullRequest.number,
          userId: link.accountId,
          login: link.login,
        }),
      );
      if (admission.observedFailure) await clearExternalFailureCause(db, admission);
    } catch (error) {
      const report = error instanceof Error ? externalFailureFromError(error) : undefined;
      if (report) await recordExternalFailure(db, report);
      // Both outcomes prove that no review request took effect.
      if (
        error instanceof RuntimeRequiredError ||
        error instanceof GitProviderRateLimitedError ||
        report?.failure.disposition === "access"
      )
        await db
          .delete(gitReviewRequests)
          .where(
            and(
              eq(gitReviewRequests.projectId, claim.projectId),
              eq(gitReviewRequests.repoUrl, claim.repoUrl),
              eq(gitReviewRequests.prNumber, claim.prNumber),
              eq(gitReviewRequests.linkId, claim.linkId),
            ),
          );
      throw error;
    }
  } catch (error) {
    if (error instanceof RuntimeIoInTransactionError) throw error;
    console.warn("[git-review] reviewer request skipped", {
      projectId: input.projectId,
      taskId: input.taskId,
      prNumber: input.pullRequest.number,
    });
  }
}

/** Optional and independent of core publication. Never consult scalar project automation. */
export async function onPinnedRequestReady(
  db: AppDb,
  f: PinnedFence,
  operationId: string,
  number: number,
) {
  try {
    const link = await db.transaction(async (tx) => {
      const live = await lockPinnedPublication(tx, f);
      if (!live.automation || !live.actor || live.mode !== "publish") return null;
      const op = await operationForCall(tx, f.anchor, f.owner, operationId);
      if (
        !("pushRequestId" in f.owner) ||
        op.prEvidence?.firstPushId !== f.owner.pushRequestId ||
        op.prEvidence.request?.number !== number
      )
        return null;
      // The locked operation serializes claims across relinks and different actors.
      const [claimed] = await tx
        .select({ linkId: gitReviewRequests.linkId })
        .from(gitReviewRequests)
        .where(
          and(
            eq(gitReviewRequests.projectId, f.owner.projectId),
            eq(gitReviewRequests.repoUrl, f.anchor.repoUrl),
            eq(gitReviewRequests.prNumber, number),
          ),
        )
        .limit(1);
      if (claimed) return null;
      const actor = await findLinkedForgeActor(
        tx,
        {
          id: f.owner.projectId,
          accountId: f.anchor.accountId,
          repoUrl: f.anchor.repoUrl,
          gitProvider: f.repository.provider,
        },
        { userId: live.actor },
      );
      if (!actor) return null;
      const claim = {
        projectId: f.owner.projectId,
        repoUrl: f.anchor.repoUrl,
        prNumber: number,
        linkId: actor.id,
      };
      const inserted = await tx
        .insert(gitReviewRequests)
        .values(claim)
        .onConflictDoNothing()
        .returning();
      return inserted.length ? actor : null;
    });
    if (link)
      await pinnedAction(
        db,
        f,
        { operationId, number, reviewLinkId: link.id },
        "request_reviewers",
        (p) => p.requestReviewers({ number, userId: link.accountId, login: link.login }),
      );
  } catch (error) {
    if (error instanceof RuntimeIoInTransactionError) throw error;
    console.warn("[git-review] pinned review skipped", { taskId: f.owner.taskId, number });
  }
}
