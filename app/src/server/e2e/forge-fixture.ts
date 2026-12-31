import { isLockContention } from "@/server/task-state/effects/lock-contention";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { OutboxError } from "@/server/integrations/outbound/errors";
import { REQUEST_KEY } from "@/server/integrations/forge/machine-inbox";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { lockedCiTask } from "@/server/integrations/forge/ci-pinned-owners";
import { armOwnedRequest } from "@/server/integrations/forge/request-work";
import { requestsFor } from "@/server/integrations/forge/request-fence";
import type { RequestProof } from "@/server/integrations/forge/request-schema";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "@/server/integrations/forge/staged-fact-namespace";
import { prepareFixtureRepository } from "./repository-fixture";
import {
  defaultProjectRemote,
  insertProjectRemote,
  readProjectRemote,
} from "@/server/git/project-remotes";
import { pinnedRepository } from "@/server/git/task-repository";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import type { AppDb } from "@/server/db/client";
import { managerKindSql } from "@/lib/manager-task";
import { not } from "drizzle-orm";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
  revokeDisclosureGrant,
} from "@/server/integrations/outbound/disclosure-grants";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
/**
 * Running-app forge API (all procedures require E2E_DB=pglite|postgres + UNC_FORGE_FAKE=1
 * and project membership). seedForgeConnection binds a real GitHub App installation
 * or GitLab PAT, coverage and OAuth identity to an existing project/workflow/runtime,
 * without activating automation. inspectForge returns redacted channels,
 * inbox decisions, outbox status, task inputs and artifacts. runForgeRouting drives
 * pending deliveries; the normal background scheduler remains responsible for sends.
 * seedForgeBranch records the immutable pushed-branch artifact used by push ownership.
 * Provider comments and request history live on the loopback server in behavioral-forge.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, isNull, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ulid } from "ulid";
import {
  encryptGithubAppSecret,
  encryptAppSecret,
  encryptGitlabInstanceSecret,
} from "@/server/app-secrets";
import {
  accountIntegrations,
  accountIntegrationProjects,
  credentialAccounts,
  instanceSettings,
  projectGitRemotes,
  workflows,
  tasks,
  agents,
  artifacts,
  gitPushRequests,
  members,
  taskChannels,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  forgeSelfOperations,
  taskInputMailbox,
  taskStates,
  taskSubscriptions,
  taskResults,
  resultAttempts,
  resultItems,
  resultReviews,
  resultAttemptPublications,
  providerEventReceipts,
  pendingAgentInputs,
  uploads,
  events,
  taskEffects,
  forgeCiHeadStates,
  codeOwnershipRecords,
} from "@/server/db/schema";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/hook-policy";
import { insertArtifact } from "@/server/engine/artifacts";
import { manualSignUp } from "@/server/auth/manual-signup";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";

import {
  forgeReplyCoordinatesSchema,
  forgeCoordinatesSchema,
} from "@/server/integrations/forge/contracts";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import {
  productionTaskEntityMutationBoundary,
  publishWorkflowChanged,
} from "@/server/engine/user-signals";
import { lockWorkflowForKind } from "@/server/engine/workflow-kind";
import { lockRuntimeForRouting } from "@/server/engine/runtime-dispatchability";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { executionPolicyFields } from "@/lib/task-policy";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { GitProviderError } from "@/server/git/errors";
import { resolveTaskState } from "@/server/task-state/resolve";
import { insertGitPushRequest } from "@/server/engine/git-push-requests";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import { assertExplicitRuntimeEligible } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import { assertForgeE2eGate, registerForgeE2eOrigin } from "./forge-network";
import { holdForgeMailForE2e } from "@/server/integrations/routing/owed-input";

export const FORGE_E2E_SECRET = "e2e-forge-webhook-secret-not-a-credential";
const projectInput = z.strictObject({ projectId: z.string().min(1) });

/** Scalar identities only: this probe never drives or waits for another effect owner. */
export async function readForgePublicationProbe(
  db: AppDb,
  reference: { projectId: string; taskId: string; attemptId: string; ownerEffectId: string },
) {
  const { projectId, taskId, attemptId, ownerEffectId } = reference;
  const [projectRows, attemptRows, items, owners, publications] = await Promise.all([
    db
      .select({
        id: projectGitRemotes.id,
        provider: projectGitRemotes.gitProvider,
        repoUrl: projectGitRemotes.repoUrl,
        forgeRepoId: projectGitRemotes.forgeRepoId,
      })
      .from(tasks)
      .innerJoin(
        projectGitRemotes,
        and(
          eq(projectGitRemotes.id, tasks.remoteId),
          eq(projectGitRemotes.projectId, tasks.projectId),
        ),
      )
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId))),
    db
      .select({ id: resultAttempts.id, resultId: resultAttempts.resultId })
      .from(resultAttempts)
      .where(
        and(
          eq(resultAttempts.id, attemptId),
          eq(resultAttempts.taskId, taskId),
          eq(resultAttempts.projectId, projectId),
        ),
      ),
    db
      .select({
        id: resultItems.id,
        registeredType: resultItems.registeredType,
        sourceTaskId: resultItems.snapshotSourceTaskId,
        branch: resultItems.snapshotBranch,
        sha: resultItems.snapshotHeadSha,
        provider: resultItems.snapshotProvider,
      })
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attemptId),
          eq(resultItems.projectId, projectId),
          eq(resultItems.role, "primary"),
        ),
      ),
    db
      .select({
        id: taskEffects.id,
        state: taskEffects.state,
        projectId: sql<string | null>`${taskEffects.payload}->>'projectId'`,
        resultId: sql<string | null>`${taskEffects.payload}->>'resultId'`,
        primaryItemId: sql<string | null>`${taskEffects.payload}->>'primaryItemId'`,
        provider: sql<string | null>`${taskEffects.payload}->>'provider'`,
        repoUrl: sql<string | null>`${taskEffects.payload}->>'repoUrl'`,
        headBranch: sql<string | null>`${taskEffects.payload}->>'headBranch'`,
        submittedHeadSha: sql<string | null>`${taskEffects.payload}->>'submittedHeadSha'`,
        baseBranch: sql<string | null>`${taskEffects.payload}->>'baseBranch'`,
        publicationCommandId: sql<string | null>`${taskEffects.payload}->>'publicationCommandId'`,
        prId: taskEffects.resultPublishProviderPullRequestId,
        prNumber: taskEffects.resultPublishProviderPullRequestNumber,
      })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          eq(taskEffects.effectKind, "result_publish"),
          eq(taskEffects.target, attemptId),
        ),
      ),
    db
      .select()
      .from(resultAttemptPublications)
      .where(
        and(
          eq(resultAttemptPublications.projectId, projectId),
          eq(resultAttemptPublications.taskId, taskId),
          eq(resultAttemptPublications.attemptId, attemptId),
        ),
      ),
  ]);
  const project = projectRows[0],
    attempt = attemptRows[0],
    item = items[0];
  const owner = owners.find((row) => row.id === ownerEffectId);
  const invalid = { ...reference, outcome: "invalid" as const, expected: null, publication: null };
  if (
    !project?.provider ||
    !project.repoUrl ||
    !project.forgeRepoId ||
    !attempt ||
    items.length !== 1 ||
    item?.registeredType !== "repository_snapshot" ||
    item.sourceTaskId !== taskId ||
    !item.branch ||
    !item.sha ||
    item.provider !== project.provider ||
    !owner ||
    owner.projectId !== projectId ||
    owner.resultId !== attempt.resultId ||
    owner.primaryItemId !== item.id ||
    owner.provider !== project.provider ||
    owner.repoUrl !== project.repoUrl ||
    owner.headBranch !== item.branch ||
    owner.submittedHeadSha !== item.sha ||
    !owner.baseBranch ||
    !owner.publicationCommandId
  )
    return invalid;
  const expected = {
    ...reference,
    resultId: attempt.resultId,
    primaryItemId: item.id,
    provider: project.provider,
    repoUrl: project.repoUrl,
    forgeRepoId: project.forgeRepoId,
    headBranch: item.branch,
    submittedHeadSha: item.sha,
    baseBranch: owner.baseBranch,
    publicationCommandId: owner.publicationCommandId,
  };
  const result = { ...reference, expected, publication: publications[0] ?? null };
  if (owner.state === "dead") return { ...result, outcome: "failed" as const };
  if (publications.length > 1) return { ...result, outcome: "invalid" as const };
  const publication = publications[0];
  if (
    publication &&
    (publication.resultId !== expected.resultId ||
      publication.primaryItemId !== expected.primaryItemId ||
      publication.provider !== expected.provider ||
      publication.headBranch !== expected.headBranch ||
      publication.submittedHeadSha !== expected.submittedHeadSha ||
      publication.baseBranch !== expected.baseBranch ||
      publication.publicationCommandId !== expected.publicationCommandId ||
      (owner.state === "succeeded" &&
        (publication.providerPullRequestId !== owner.prId ||
          publication.providerPullRequestNumber !== owner.prNumber)) ||
      !publication.providerPullRequestId ||
      !Number.isSafeInteger(publication.providerPullRequestNumber) ||
      publication.providerPullRequestNumber <= 0)
  )
    return { ...result, outcome: "invalid" as const };
  const live = owners.some(
    (row) => row.state === "pending" || row.state === "leased" || row.state === "ambiguous",
  );
  return {
    ...result,
    outcome:
      publication && owner.state === "succeeded" && !live
        ? ("succeeded" as const)
        : ("pending" as const),
  };
}

/** Bound on waiting for a foreign sweeper's live lease on the exact publication owner. */
export const FORGE_PUBLICATION_SETTLE_MS = 30_000;

/**
 * Observe the exact publication owner while another sweeper (the background
 * scheduler) holds its lease; never steals it. Owner state is read strictly
 * before the probe, so a probe returned for a released lease postdates release.
 */
export async function settleForgePublicationProbe(
  db: AppDb,
  reference: Parameters<typeof readForgePublicationProbe>[1],
  options: {
    now?: () => number;
    wait?: () => Promise<void>;
    readProbe?: typeof readForgePublicationProbe;
  } = {},
) {
  const now = options.now ?? Date.now;
  const deadline = now() + FORGE_PUBLICATION_SETTLE_MS;
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  const readProbe = options.readProbe ?? readForgePublicationProbe;
  for (;;) {
    const [owner] = await db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(eq(taskEffects.id, reference.ownerEffectId));
    const probe = await readProbe(db, reference);
    if (probe.outcome !== "pending" || owner?.state !== "leased") return probe;
    if (now() >= deadline)
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Publication owner ${reference.ownerEffectId} stayed leased`,
      });
    await wait();
  }
}

export async function settleForgeManualPush(
  db: AppDb,
  effectId: string,
  options: { now?: () => number; wait?: () => Promise<void> } = {},
) {
  const now = options.now ?? Date.now;
  const deadline = now() + FORGE_PUBLICATION_SETTLE_MS;
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  for (;;) {
    const [effect] = await db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(eq(taskEffects.id, effectId));
    if (!effect) throw new Error("Missing manual push owner");
    if (effect.state === "succeeded") return "succeeded" as const;
    if (effect.state !== "leased" && effect.state !== "pending") return "failed" as const;
    if (now() >= deadline)
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Push owner ${effectId} did not settle`,
      });
    await wait();
  }
}

export const forgeE2eProcedures = {
  /** Seeds an archived dependency for recovery UI; normal deletion keeps its loop pins. */
  seedArchivedForgeWorkflow: protectedProcedure
    .input(projectInput.extend({ workflowId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const changed = await ctx.db.transaction(async (tx) => {
        const workflow = await lockWorkflowForKind(tx, input.workflowId, "update");
        if (workflow?.projectId !== project.id)
          throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
        if (workflow.deletedAt !== null) return false;
        await tx
          .update(workflows)
          .set({ deletedAt: new Date() })
          .where(eq(workflows.id, workflow.id));
        return true;
      });
      if (changed) await publishWorkflowChanged(ctx.db, project.id);
      return { ok: true as const };
    }),
  seedForgeConnection: protectedProcedure
    .input(
      projectInput.extend({
        provider: z.enum(["github", "gitlab"]),
        auth: z.enum(["app", "pat"]).default("app"),
        linkedGithubPush: z.literal(true).optional(),
        selfHostedGitlab: z.literal(true).optional(),
        workflowId: z.string().min(1),
        runtimeId: z.string().min(1),
        installationId: z.number().int().positive(),
        fixtureOrigin: z.url(),
        repoPath: z.string().regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/),
        repositoryId: z
          .string()
          .regex(/^[1-9][0-9]*$/)
          .default("7"),
        providerUserId: z
          .string()
          .regex(/^[1-9][0-9]*$/)
          .default("1"),
        providerLogin: z.string().min(1).default("alice"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [workflow] = await ctx.db
        .select()
        .from(workflows)
        .where(and(eq(workflows.id, input.workflowId), eq(workflows.projectId, project.id)));
      if (!workflow) throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
      const runtime = await ctx.db.transaction((tx) =>
        lockRuntimeForRouting(tx, {
          runtimeId: input.runtimeId,
          projectId: project.id,
          accountId: project.accountId,
          actorUserId: ctx.session.user.id,
          creatorUserId: ctx.session.user.id,
        }),
      );
      if (runtime.kind === "blocked")
        throw new TRPCError({
          code: runtime.reason === "no_runtime_bound" ? "NOT_FOUND" : "FORBIDDEN",
          message: runtime.reason,
        });
      const host =
        input.provider === "github"
          ? "github.com"
          : input.selfHostedGitlab
            ? "gitlab.example.test"
            : "gitlab.com";
      const repoUrl = `https://${host}/${input.repoPath}`;
      const useApp = input.provider === "github" && input.auth === "app";
      const integrationId = useApp ? ulid() : null;
      const linkedGithubPush = input.provider === "github" && input.linkedGithubPush;
      // Linked GitHub writers need an OAuth issuer even for PAT-backed automation.
      if (integrationId || linkedGithubPush) {
        const pair = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
          publicKeyEncoding: { type: "spki", format: "pem" },
        });
        await ctx.db
          .insert(instanceSettings)
          .values({
            key: "github_app",
            value: {
              name: "Forge fixture",
              ownerLogin: "e2e",
              ownerType: "Organization",
              htmlUrl: "https://github.com/apps/unc-e2e-forge",
              permissions: {},
              events: [],
              createdByUserId: ctx.session.user.id,
              createdAt: new Date().toISOString(),
              appId: 4701,
              slug: "unc-e2e-forge",
              clientId: "e2e-client",
              clientSecretCiphertext: encryptGithubAppSecret(
                "clientSecret",
                "fixture-client-secret",
              ),
              privateKeyCiphertext: encryptGithubAppSecret("privateKey", pair.privateKey),
              webhookSecretCiphertext: encryptGithubAppSecret("webhookSecret", FORGE_E2E_SECRET),
            },
          })
          .onConflictDoNothing();
      }
      if (integrationId) {
        registerForgeE2eOrigin(input.installationId, input.fixtureOrigin);
        await ctx.db.transaction(async (tx) => {
          await lockAccountDeletionAuthority(tx, project.accountId);
          await lockGitCoverageChange(tx, project.accountId);
          await tx.insert(accountIntegrations).values({
            id: integrationId,
            accountId: project.accountId,
            provider: "github_app",
            externalId: String(input.installationId),
            displayName: "Forge fixture",
            createdBy: ctx.session.user.id,
            config: {
              targetLogin: input.repoPath.split("/")[0] ?? "e2e",
              targetType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              boundByUserId: ctx.session.user.id,
              coverageSyncedAt: new Date().toISOString(),
              capabilities: {
                checkedAt: new Date().toISOString(),
                events: [
                  "issues",
                  "issue_comment",
                  "pull_request",
                  "pull_request_review",
                  "pull_request_review_comment",
                  "push",
                  "check_run",
                  "check_suite",
                  "workflow_run",
                  "workflow_job",
                  "release",
                  "create",
                  "deployment",
                  "deployment_status",
                  "status",
                ],
                appPermissions: null,
                permissions: {
                  contents: "write",
                  metadata: "read",
                  issues: "write",
                  pull_requests: "write",
                  administration: "read",
                  actions: "read",
                  checks: "read",
                  workflows: "write",
                  statuses: "read",
                  deployments: "read",
                  emails: "read",
                },
              },
            },
            coverage: [
              {
                repoId: input.repositoryId,
                fullName: input.repoPath,
                key: input.repoPath.toLowerCase(),
              },
            ],
          });
          await tx.insert(accountIntegrationProjects).values({
            accountId: project.accountId,
            projectId: project.id,
            accountIntegrationId: integrationId,
          });
        });
      }
      const owner = { accountId: project.accountId, projectId: project.id };
      const tokenRepository = !useApp
        ? await prepareFixtureRepository(
            ctx.db,
            {
              accountId: project.accountId,
              actorUserId: ctx.session.user.id,
            },
            {
              repoUrl,
              gitProvider: input.provider,
              forgeRepoId: input.repositoryId,
              defaultBranch: "main",
            },
          )
        : null;
      const remote = await ctx.db.transaction(async (tx) =>
        tokenRepository
          ? tokenRepository(tx, project.id)
          : insertProjectRemote(tx, {
              ...owner,
              ...repositoryCoordinates(repoUrl),
              defaultBranch: "main",
              forgeRepoId: input.repositoryId,
              state: "attached",
            }),
      );
      const callbackPath = `/api/webhooks/${project.id}/${remote.id}`;
      if (!useApp)
        await ctx.db
          .update(projectGitRemotes)
          .set({
            webhookId: "9",
            webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
            webhookInstalledGeneration: randomUUID(),
            webhookCallbackUrl: new URL(callbackPath, input.fixtureOrigin).toString(),
            webhookSecret: encryptAppSecret(
              {
                table: "project_git_remotes",
                column: "webhook_secret_ciphertext",
                rowId: remote.id,
              },
              FORGE_E2E_SECRET,
            ),
          })
          .where(eq(projectGitRemotes.id, remote.id));
      const issuer = linkedGithubPush ? await loadGithubAppCredentials(ctx.db) : null;
      await ctx.db.insert(credentialAccounts).values({
        id: randomUUID(),
        ...(issuer && {
          oauthClientId: issuer.clientId,
          accessToken: encryptAppSecret(
            credentialAccountTokenRef("access_token_ciphertext", {
              userId: ctx.session.user.id,
              providerId: input.provider,
              accountId: input.providerUserId,
            }),
            "e2e-github-writer-token",
          ),
        }),
        providerId: input.provider,
        accountId: input.providerUserId,
        userId: ctx.session.user.id,
        forgeLogin: input.providerLogin,
      });
      const app = useApp ? await loadGithubAppCredentials(ctx.db) : null;
      return {
        projectId: project.id,
        runtimeId: runtime.runtime.id,
        integrationId,
        repoUrl,
        repoPath: input.repoPath,
        repoId: input.repositoryId,
        installationId: input.installationId,
        remoteId: remote.id,
        callbackPath,
        signingSecret: app?.webhookSecret ?? FORGE_E2E_SECRET,
        appSlug: app?.slug ?? null,
      };
    }),
  seedForgeWriter: protectedProcedure
    .input(
      projectInput.extend({
        provider: z.enum(["github", "gitlab"]),
        providerUserId: z.string().regex(/^[1-9][0-9]*$/),
        login: z.string().min(1),
        email: z.email(),
        handle: z.string().min(1),
        loopbackGitlabInstance: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      let providerId: string = input.provider;
      if (input.loopbackGitlabInstance) {
        await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
        const remote = await defaultProjectRemote(ctx.db, {
          accountId: project.accountId,
          projectId: project.id,
        });
        const repo = remote ? new URL(remote.repoUrl) : null;
        if (
          input.provider !== "gitlab" ||
          remote?.gitProvider !== "gitlab" ||
          repo?.protocol !== "https:" ||
          repo.hostname !== "127.0.0.1" ||
          !repo.port ||
          repo.username ||
          repo.password ||
          repo.search ||
          repo.hash ||
          repo.pathname !== "/fixture/repository"
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Current loopback GitLab project required",
          });
        const [existing] = await ctx.db
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.accountId, project.accountId),
              eq(accountIntegrations.provider, "gitlab_instance"),
              eq(accountIntegrations.externalId, repo.host),
            ),
          );
        if (!existing) {
          const id = ulid();
          await ctx.db.insert(accountIntegrations).values({
            id,
            accountId: project.accountId,
            provider: "gitlab_instance",
            externalId: repo.host,
            displayName: "Loopback GitLab human prerequisite",
            createdBy: ctx.session.user.id,
            config: {
              applicationId: "loopback-fixture-application",
              clientSecretCiphertext: encryptGitlabInstanceSecret(
                id,
                "loopback-fixture-oauth-secret",
              ),
            },
          });
        }
        const resolved = await forgeIdentityProviderId(ctx.db, {
          accountId: project.accountId,
          provider: "gitlab",
          host: repo.host,
        });
        if (!resolved) throw new Error("Loopback GitLab identity prerequisite missing");
        providerId = resolved;
      }
      const { userId } = await manualSignUp(ctx.db, {
        email: input.email,
        password: "password12345",
        handle: input.handle,
      });
      await ctx.db.insert(members).values({
        id: ulid(),
        organizationId: project.accountId,
        userId,
        role: "member",
        createdAt: new Date(),
      });
      await ctx.db.insert(credentialAccounts).values({
        id: randomUUID(),
        providerId,
        accountId: input.providerUserId,
        forgeLogin: input.login,
        ...(input.loopbackGitlabInstance && {
          oauthClientId: "loopback-fixture-application",
          accessToken: encryptAppSecret(
            credentialAccountTokenRef("access_token_ciphertext", {
              userId,
              providerId,
              accountId: input.providerUserId,
            }),
            "loopback-gitlab-writer-" + input.providerUserId,
          ),
        }),
        userId,
      });
      return { userId };
    }),
  gateForgeMail: protectedProcedure
    .input(
      projectInput.extend({
        taskId: z.string(),
        action: z.enum(["hold", "rotate", "release"]),
        claimId: z.uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      if (input.action === "rotate" && input.claimId) {
        const changed = await ctx.db
          .update(taskSubscriptions)
          .set({ generation: sql`${taskSubscriptions.generation}+1` })
          .where(
            and(
              eq(taskSubscriptions.taskId, task.id),
              eq(taskSubscriptions.id, input.claimId),
              eq(taskSubscriptions.status, "open"),
            ),
          )
          .returning({ id: taskSubscriptions.id });
        if (!changed.length) throw Error("Missing open claim");
        return;
      }
      holdForgeMailForE2e(task.id, input.action === "hold");
      if (input.action === "release") {
        await ctx.db
          .update(taskInputMailbox)
          .set({ dueAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(taskInputMailbox.taskId, task.id),
              isNull(taskInputMailbox.drainedAt),
              sql`${taskInputMailbox.presentation}->'obligation' is not null`,
            ),
          );
        wakeDueWorkJobs(["staged-forge-mailbox"]);
      }
    }),
  inspectForge: protectedProcedure.input(projectInput).query(async ({ ctx, input }) => {
    assertForgeE2eGate();
    const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const ownedTasks = await ctx.db
      .select({
        id: tasks.id,
        title: tasks.title,
        content: tasks.content,
        integrationOriginChannelKey: tasks.integrationOriginChannelKey,
        automaticResultChannelKey: tasks.automaticResultChannelKey,
        phase: taskStates.phase,
        outcome: taskStates.outcome,
        closureCause: taskStates.closureCause,
      })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(and(eq(tasks.projectId, project.id), not(managerKindSql(tasks.kind))));
    const ids = ownedTasks.map((task) => task.id);
    const publicationOwners = ids.length
      ? await ctx.db
          .select({ id: taskEffects.id, taskId: taskEffects.taskId, target: taskEffects.target })
          .from(taskEffects)
          .where(
            and(inArray(taskEffects.taskId, ids), eq(taskEffects.effectKind, "result_publish")),
          )
      : [];
    const publicationProbes = await Promise.all(
      publicationOwners.map((owner) =>
        readForgePublicationProbe(ctx.db, {
          projectId: project.id,
          taskId: owner.taskId,
          attemptId: owner.target,
          ownerEffectId: owner.id,
        }),
      ),
    );

    const deliveries = await ctx.db
      .select({
        id: integrationInboxDeliveries.id,
        inboxId: integrationInboxDeliveries.inboxId,
        taskId: integrationInboxDeliveries.taskId,
        decision: integrationInboxDeliveries.decision,
        reason: integrationInboxDeliveries.reason,
        loopId: integrationInboxDeliveries.selectedLoopId,
        revisionId: integrationInboxDeliveries.selectedRevisionId,
        status: integrationInboxDeliveries.status,
      })
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.accountId, project.accountId));
    return {
      tasks: ownedTasks,
      publicationProbes,
      deliveries,
      pushes: ids.length
        ? (
            await ctx.db
              .select({
                id: gitPushRequests.id,
                taskId: gitPushRequests.taskId,
                repoUrl: gitPushRequests.repoUrl,
                forgeRepoId: gitPushRequests.forgeRepoId,
                gitProvider: gitPushRequests.gitProvider,
                defaultBranch: gitPushRequests.defaultBranch,
                branch: gitPushRequests.branch,
                expectedRemoteHeadSha: gitPushRequests.expectedRemoteHeadSha,
                codeTargetEpoch: gitPushRequests.codeTargetEpoch,
                state: gitPushRequests.state,
                headSha: gitPushRequests.headSha,
                sendAttempts: gitPushRequests.sendAttempts,
                credentialPrincipal: gitPushRequests.credentialPrincipal,
                command: gitPushRequests.command,
              })
              .from(gitPushRequests)
              .where(
                and(
                  eq(gitPushRequests.projectId, project.id),
                  inArray(gitPushRequests.taskId, ids),
                ),
              )
          ).map(({ command, ...row }) => ({
            ...row,
            commandHash: command
              ? createHash("sha256").update(JSON.stringify(command)).digest("hex")
              : null,
          }))
        : [],
      ownership: await ctx.db
        .select({
          taskId: codeOwnershipRecords.taskId,
          commitSha: codeOwnershipRecords.commitSha,
          kind: codeOwnershipRecords.kind,
        })
        .from(codeOwnershipRecords)
        .where(eq(codeOwnershipRecords.accountId, project.accountId)),
      gates: await Promise.all(
        ids.map(async (taskId) => ({
          taskId,
          state: await resolveTaskState(ctx.db, taskId, { lockRows: false }),
        })),
      ),
      channels: ids.length
        ? await ctx.db
            .select({
              id: taskChannels.id,
              taskId: taskChannels.taskId,
              provider: taskChannels.provider,
              kind: taskChannels.kind,
              logicalKey: taskChannels.logicalKey,
              privacy: taskChannels.privacy,
              status: taskChannels.status,
              loopRevisionId: taskChannels.loopRevisionId,
              targetNumber: sql<number>`${taskChannels.coordinates}->>'number'`.mapWith(Number),
              result: taskChannels.result,
            })
            .from(taskChannels)
            .where(inArray(taskChannels.taskId, ids))
        : [],
      outbox: await ctx.db
        .select({
          id: integrationOutbox.id,
          taskId: integrationOutbox.taskId,
          op: integrationOutbox.op,
          status: integrationOutbox.status,
          errorCode: integrationOutbox.lastErrorCode,
        })
        .from(integrationOutbox)
        .where(eq(integrationOutbox.accountId, project.accountId)),
      agents: ids.length
        ? await ctx.db
            .select({ id: agents.id, taskId: agents.taskId, wireName: agents.wireName })
            .from(agents)
            .where(inArray(agents.taskId, ids))
        : [],
      inputs: ids.length
        ? await ctx.db
            .select({
              taskId: taskInputMailbox.taskId,
              message: taskInputMailbox.payload,
              deliveryId: taskInputMailbox.deliveryId,
              drainedAt: taskInputMailbox.drainedAt,
              claimId: sql<
                string | null
              >`${taskInputMailbox.presentation}#>>'{obligation,claim,id}'`,
            })
            .from(taskInputMailbox)
            .where(inArray(taskInputMailbox.taskId, ids))
        : [],
      claims: ids.length
        ? await ctx.db
            .select({
              id: taskSubscriptions.id,
              taskId: taskSubscriptions.taskId,
              channelId: taskSubscriptions.channelId,
              purpose: taskSubscriptions.purpose,
              loopRevisionId: taskSubscriptions.loopRevisionId,
              loopId: taskSubscriptions.loopId,
              triggerProvider: taskSubscriptions.triggerProvider,
            })
            .from(taskSubscriptions)
            .where(inArray(taskSubscriptions.taskId, ids))
        : [],
      attempts: ids.length
        ? await ctx.db
            .select({
              id: resultAttempts.id,
              taskId: resultAttempts.taskId,
              resultId: resultAttempts.resultId,
              state: resultAttempts.state,
              validationStanding: resultAttempts.validationStanding,
            })
            .from(resultAttempts)
            .where(inArray(resultAttempts.taskId, ids))
        : [],
      reviews: ids.length
        ? await ctx.db
            .select({
              id: resultReviews.id,
              taskId: resultReviews.taskId,
              decision: resultReviews.decision,
              feedback: resultReviews.feedback,
              providerEventReceiptId: resultReviews.providerEventReceiptId,
            })
            .from(resultReviews)
            .where(inArray(resultReviews.taskId, ids))
        : [],
      publications: await ctx.db
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.projectId, project.id)),
      receipts: await ctx.db
        .select({
          id: providerEventReceipts.id,
          deliveryId: providerEventReceipts.deliveryId,
          taskId: providerEventReceipts.taskId,
          eventKind: providerEventReceipts.eventKind,
          resolution: providerEventReceipts.resolution,
        })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.projectId, project.id)),
      inbox: await ctx.db
        .select({
          id: integrationInbox.id,
          eventType: integrationInbox.eventType,
          eventClass: integrationInbox.eventClass,
          payload: integrationInbox.payload,
          completion: sql<
            string | null
          >`${integrationInbox.accessTarget}#>>'{frozen,completion,kind}'`,
        })
        .from(integrationInbox)
        .where(eq(integrationInbox.accountId, project.accountId))
        .orderBy(asc(integrationInbox.receivedAt), asc(integrationInbox.id)),
      pendingInputs: ids.length
        ? await ctx.db
            .select({
              id: pendingAgentInputs.id,
              taskId: pendingAgentInputs.taskId,
              payload: pendingAgentInputs.payload,
              deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
              integrationDeliveryId: pendingAgentInputs.integrationDeliveryId,
            })
            .from(pendingAgentInputs)
            .where(inArray(pendingAgentInputs.taskId, ids))
        : [],
      uploads: await ctx.db
        .select({
          id: uploads.id,
          taskId: uploads.taskId,
          filename: uploads.filename,
          sizeBytes: uploads.sizeBytes,
        })
        .from(uploads)
        .where(eq(uploads.projectId, project.id)),
      events: ids.length
        ? await ctx.db
            .select({
              id: events.id,
              taskId: events.taskId,
              eventType: events.eventType,
              payload: events.payload,
            })
            .from(events)
            .where(inArray(events.taskId, ids))
        : [],
      tags: await ctx.db
        .select({
          taskId: integrationInbox.taskId,
          tag: sql<string>`${integrationInbox.payload}->>'tag'`,
          head: sql<string>`${integrationInbox.payload}->>'head'`,
        })
        .from(integrationInbox)
        .where(
          and(
            eq(integrationInbox.accountId, project.accountId),
            eq(integrationInbox.eventType, "forge-confirmed-tag:v1"),
            eq(integrationInbox.connectionKey, "forge-confirmed-tag:v1"),
          ),
        ),
      ci: await ctx.db
        .select({
          id: forgeCiHeadStates.id,
          headSha: forgeCiHeadStates.headSha,
          generation: forgeCiHeadStates.generation,
          lastOutcome: forgeCiHeadStates.lastOutcome,
          observedBranches: forgeCiHeadStates.observedBranches,
          demandRevision: forgeCiHeadStates.demandRevision,
          coveredDemandRevision: forgeCiHeadStates.coveredDemandRevision,
          inventoryStatus: forgeCiHeadStates.inventoryStatus,
          retryLastError: forgeCiHeadStates.retryLastError,
          dueAt: forgeCiHeadStates.dueAt,
        })
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.accountId, project.accountId)),
      effects: ids.length
        ? await ctx.db
            .select({
              id: taskEffects.id,
              taskId: taskEffects.taskId,
              kind: taskEffects.effectKind,
              target: taskEffects.target,
              state: taskEffects.state,
              lastError: taskEffects.lastError,
            })
            .from(taskEffects)
            .where(inArray(taskEffects.taskId, ids))
        : [],
      artifacts: ids.length
        ? await ctx.db
            .select({
              taskId: artifacts.taskId,
              type: artifacts.type,
              prNumber: artifacts.prNumber,
              refData: artifacts.refData,
            })
            .from(artifacts)
            .where(inArray(artifacts.taskId, ids))
        : [],
    };
  }),
  gatePinnedRequest: protectedProcedure
    .input(
      projectInput.extend({
        taskId: z.string().min(1),
        sha: z.string().regex(/^[a-f0-9]{40}$/),
        requestId: z.string().min(1),
        release: z.object({ deliveryId: z.uuid(), factId: z.uuid() }).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const scope = sql`d.inbox_id=i.id and i.account_id=${project.accountId}
        and i.task_id=${input.taskId} and i.connection_key=${REQUEST_KEY}
        and i.payload->>'projectId'=${project.id} and i.payload->>'sha'=${input.sha}
        and i.payload->>'requestId'=${input.requestId} and ${liveRequestOwnerSql(sql`i`)}
        and d.machine_kind='request' and d.status='pending' and d.claim_token is null
        and d.retry_gave_up_at is null`;
      // Park a future periodic poll. An urgent handoff changes due_at but
      // cannot be consumed until we release the independent scheduling floor.
      const gate = sql`timestamptz '2099-01-01 00:00:00+00'`;
      if (!input.release) {
        return ctx.db
          .transaction(async (tx) => {
            // Changes requested retires the designation. Establish a normal
            // periodic poll on the current artifact proof before the push.
            const [task] = await tx
              .select({ base: tasks.baseBranch })
              .from(tasks)
              .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)));
            if (!task) throw new TRPCError({ code: "NOT_FOUND" });
            const owner = await lockedCiTask(tx, input.taskId, input.sha);
            if (!owner) return null;
            const proof = requestsFor(owner, input.sha, task.base).find(
              (r) => r.requestId === input.requestId,
            );
            if (!proof) return null;
            const id = await armOwnedRequest(tx, proof, owner.pin);
            if (!id) return null;
            const { rows } = await tx.execute<{ id: string }>(sql`
            update integration_inbox_deliveries d set due_at=${gate}, retry_not_before=${gate}
            from integration_inbox i where ${scope}
            and d.id=${id} and d.retry_not_before is null and d.due_at is not null returning d.id`);
            return rows[0]?.id ?? null;
          })
          .catch((error: Error) => {
            // The poll only has a gate once this transaction commits.
            if (isLockContention(error)) return null;
            throw error;
          });
      }
      // The exact proof must have become due in the fact's own handoff
      // transaction, not via a periodic refresh or a separate observation.
      const { rows } = await ctx.db.execute<{ id: string }>(sql`
        update integration_inbox_deliveries d set retry_not_before=null
        from integration_inbox i, integration_inbox f where ${scope}
          and d.id=${input.release.deliveryId} and d.retry_not_before=${gate}
          and d.due_at <= statement_timestamp() and d.xmin=f.xmin
          and f.id=${input.release.factId} and f.account_id=i.account_id
          and f.connection_key=${FORGE_STAGED_FACT_CONNECTION_KEY}
          and f.access_target#>>'{frozen,completion,kind}'='handed_off'
          and jsonb_path_query_array(f.access_target, '$.frozen.machine.recipients[*].requests[*]') @> jsonb_build_array(i.payload)
        returning d.id`);
      if (rows.length) wakeDueWorkJobs(["forge-pinned-delivery"]);
      return rows[0]?.id ?? null;
    }),
  inspectPinnedPublication: protectedProcedure
    .input(projectInput.extend({ taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ remoteId: tasks.remoteId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)));
      if (!task?.remoteId) throw new TRPCError({ code: "NOT_FOUND" });
      const op = forgeSelfOperations;
      const i = integrationInbox;
      const operations = await ctx.db
        .select({
          id: op.id,
          key: op.ownerKey,
          sha: op.sha,
          repoId: op.repoId,
          evidence: op.prEvidence,
        })
        .from(op)
        .where(
          and(
            eq(op.taskId, input.taskId),
            eq(op.accountId, project.accountId),
            eq(op.kind, "pr_open"),
          ),
        );
      const pushes = await ctx.db
        .select({
          id: i.id,
          completion: sql<string | null>`${i.accessTarget}#>>'{frozen,completion,kind}'`,
          requests: sql<
            RequestProof[]
          >`jsonb_path_query_array(${i.accessTarget}, '$.frozen.machine.recipients[*].requests[*]')`,
        })
        .from(i)
        .where(
          and(
            eq(i.accountId, project.accountId),
            eq(i.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
            eq(i.eventClass, "provider_state_fact"),
            sql`${i.payload}->>'event'='Push Hook'`,
            sql`${i.accessTarget}#>>'{frozen,target,projectId}'=${project.id}`,
            sql`${i.accessTarget}#>>'{frozen,target,remoteId}'=${task.remoteId}`,
          ),
        )
        .orderBy(asc(i.id));
      return { operations, pushes };
    }),
  probeForgeRepositoryReads: protectedProcedure
    .input(projectInput)
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const ref = { accountId: project.accountId, projectId: project.id };
      const remote = await defaultProjectRemote(ctx.db, ref);
      if (!remote) throw new TRPCError({ code: "PRECONDITION_FAILED" });
      const provider = await createRemoteProvider(ctx.db, { ...ref, remoteId: remote.id });
      const operations = [
        ["getPullRequest", () => provider.getPullRequestStatus({ number: 1 })],
        ["getPullRequestTarget", () => provider.getPullRequestTarget({ number: 1 })],
      ] as const;
      const outcomes: { operation: string; reason: string | null }[] = [];
      for (const [operation, run] of operations) {
        try {
          await run();
          outcomes.push({ operation, reason: null });
        } catch (error) {
          if (!(error instanceof GitProviderError)) throw error;
          outcomes.push({ operation, reason: error.errorClass ?? "unknown" });
        }
      }
      return outcomes;
    }),
  runForgeRouting: protectedProcedure
    .input(
      projectInput.extend({
        ciRecoveryOnly: z.boolean().optional(),
        pendingRead: z
          .object({
            taskId: z.string().min(1),
            id: z.uuid(),
            sha: z.string().regex(/^[a-f0-9]{40}$/),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const pending = input.pendingRead;
      if (input.ciRecoveryOnly && pending) {
        // Only move the existing pending safety deadline. The scheduler must
        // discover, lease and run the head without a completion webhook.
        const h = forgeCiHeadStates;
        const [owner] = await ctx.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, pending.taskId), eq(tasks.projectId, project.id)));
        if (!owner) throw new TRPCError({ code: "NOT_FOUND" });
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, owner.id, async (ownerTx) => {
              await ownerTx
                .update(h)
                .set({ dueAt: sql`statement_timestamp()` })
                .where(
                  and(
                    eq(h.accountId, project.accountId),
                    sql`${project.id} = ANY(${h.projectIds})`,
                    eq(h.id, pending.id),
                    eq(h.headSha, pending.sha),
                    eq(h.inventoryStatus, "pending"),
                    sql`${h.dueAt} > statement_timestamp()`,
                    isNull(h.claimToken),
                    isNull(h.retryNotBefore),
                    isNull(h.retryGaveUpAt),
                  ),
                );
              return { value: undefined, sources: ["forge_ci_head_states"] as const };
            }),
          ),
          [owner.id],
        );
      }
      wakeDueWorkJobs(
        input.ciRecoveryOnly
          ? ["forge-pinned-ci", "forge-pinned-ciLease", "forge-pinned-parked"]
          : [
              "staged-forge-inbox-delivery",
              "staged-forge-mailbox",
              "staged-forge-outbox-dispatch",
              "staged-forge-outbox-reconcile",
              "forge-pinned-direct",
              "forge-pinned-facts",
              "forge-pinned-reservations",
              "forge-pinned-tags",
              "forge-pinned-ci",
              "forge-pinned-ciLease",
              "forge-pinned-parked",
              "forge-pinned-delivery",
              "forge-pinned-deliveryLease",
            ],
      );
      return { woken: true };
    }),
  seedForgePublicResultChannel: protectedProcedure
    .input(
      projectInput.extend({
        taskId: z.string().min(1),
        number: z.number().int().positive().default(99),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const [origin] = await ctx.db
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, task.id), eq(taskChannels.result, true)))
        .limit(1);
      if (origin?.privacy !== "public") throw new TRPCError({ code: "PRECONDITION_FAILED" });
      const coordinates = {
        ...forgeCoordinatesSchema.parse(origin.coordinates),
        number: input.number,
        confidential: false,
      };
      const id = randomUUID();
      await ctx.db.insert(taskChannels).values({
        ...origin,
        id,
        coordinates,
        logicalKey: channelLogicalKey({
          provider: origin.provider,
          kind: origin.kind,
          destination: coordinates,
          triggerOrigin: false,
          result: true,
        }),
        result: true,
        lifecycleSeq: 0,
      });
      await declareTaskEntitySources(ctx.db, task.id, ["task_channels"]);
      return { id };
    }),
  prepareForgeResultDisclosure: protectedProcedure
    .input(projectInput.extend({ taskId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      const [origin] = task
        ? await ctx.db
            .select()
            .from(taskChannels)
            .where(and(eq(taskChannels.taskId, task.id), eq(taskChannels.result, true)))
            .limit(1)
        : [];
      if (!task || !origin) throw new TRPCError({ code: "NOT_FOUND" });
      const coordinates = {
        ...forgeReplyCoordinatesSchema.parse(origin.coordinates),
        number: 99,
        targetKind: "pr" as const,
        confidential: false,
      };
      const publicId = randomUUID();
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({
                integrationOriginChannelKey: origin.logicalKey,
                automaticResultChannelKey: origin.logicalKey,
              })
              .where(eq(tasks.id, task.id));
            await ownerTx
              .update(taskChannels)
              .set({ privacy: "private", ownerUserId: ctx.session.user.id })
              .where(eq(taskChannels.id, origin.id));
            await ownerTx.insert(taskChannels).values({
              ...origin,
              id: publicId,
              kind: "pr_comment",
              coordinates,
              privacy: "public",
              ownerUserId: null,
              side: false,
              result: true,
              lifecycleSeq: 0,
              logicalKey: channelLogicalKey({
                provider: origin.provider,
                kind: "pr_comment",
                destination: coordinates,
                triggerOrigin: false,
                result: true,
              }),
            });
            return { value: undefined, sources: ["tasks", "task_channels"] as const };
          }),
        ),
        [task.id],
      );
      return { sourceId: origin.id, destinationId: publicId };
    }),
  shareForgeResult: protectedProcedure
    .input(
      projectInput.extend({
        taskId: z.string().min(1),
        attemptId: z.string().min(1),
        sourceId: z.uuid(),
        destinationId: z.uuid(),
        probe: z.enum(["unbound", "system", "revoked"]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(async (tx) => {
        const [task] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
          .for("no key update");
        if (!task) throw new TRPCError({ code: "NOT_FOUND" });
        const [current] = await tx
          .select({ attempt: resultAttempts })
          .from(taskResults)
          .innerJoin(
            resultAttempts,
            and(
              eq(resultAttempts.id, taskResults.currentAttemptId),
              eq(resultAttempts.resultId, taskResults.id),
            ),
          )
          .where(
            and(
              eq(taskResults.taskId, task.id),
              eq(resultAttempts.id, input.attemptId),
              inArray(taskResults.state, ["open", "accepted"]),
            ),
          );
        if (!current)
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Stale Result attempt" });
        const { attempt } = current;
        const grant = await createDisclosureGrant(tx, {
          taskId: task.id,
          ownerUserId: ctx.session.user.id,
          sourceChannelId: input.sourceId,
          generation: 1,
          purpose: "result",
          target: {
            kind: "result_attempt",
            id: attempt.id,
            revision: String(attempt.attemptNumber),
          },
          coveredEntities: [],
          consentSnapshot: {
            taskTitle: task.title,
            resultSummary: attempt.summary,
            hasDocumentProposals: false,
            documents: [],
          },
          destinationChannelIds: [input.destinationId],
          idempotencyKey: `forge-share:${attempt.id}`,
        });
        const card = {
          subject: { taskId: task.id, channelId: input.destinationId },
          op: "result_card",
          payload: {
            op: "result_card",
            phase: "review",
            attemptId: attempt.id,
            text: attempt.summary,
          },
          actor: { kind: "system" },
          idempotencyKey: `result-disclosure:${grant.id}:${input.destinationId}`,
        } as const;
        const disclosure = { grantId: grant.id, generation: grant.generation };
        if (input.probe) {
          // A probe always rolls back, even on unexpected admission.
          if (input.probe === "revoked")
            await revokeDisclosureGrant(tx, { ...disclosure, ownerUserId: ctx.session.user.id });
          try {
            if (input.probe === "system")
              await enqueueOutboxOp(tx, {
                ...card,
                op: "post",
                payload: { op: "post", text: attempt.summary },
              });
            else if (input.probe === "unbound") await enqueueOutboxOp(tx, card);
            else await enqueueDisclosureOutbox(tx, { ...card, disclosure });
          } catch (error) {
            if (error instanceof OutboxError)
              throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.code });
            throw error;
          }
          throw new Error("Unauthorized Forge operation admitted");
        }
        const op = await enqueueDisclosureOutbox(tx, { ...card, disclosure });
        return { grantId: grant.id, opId: op.id };
      });
    }),
  driveForgePublication: protectedProcedure
    .input(
      projectInput
        .extend({
          taskId: z.string().min(1),
          coordinatorAgentId: z.number().int().positive(),
          mode: z.enum(["push", "result"]),
          awaitPushSettlement: z.boolean().default(true),
          branch: z.string().min(1).max(256),
          sha: z.string().regex(/^[a-f0-9]{40}$/),
          summary: z.string().min(1).max(4096).default("Forge repository Result"),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)));
      const [coordinator] = await ctx.db
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.id, input.coordinatorAgentId),
            eq(agents.taskId, input.taskId),
            eq(agents.wireName, "coordinator"),
          ),
        );
      const remote = task?.remoteId
        ? await readProjectRemote(ctx.db, {
            accountId: project.accountId,
            projectId: project.id,
            id: task.remoteId,
          })
        : null;
      if (!task || !coordinator?.runtimeId || !remote?.forgeRepoId || !task.baseBranch)
        throw new TRPCError({ code: "PRECONDITION_FAILED" });
      await assertExplicitRuntimeEligible(
        ctx.db,
        coordinator.runtimeId,
        project.accountId,
        ctx.session.user.id,
      );
      const binding = pinnedRepository(remote, task.baseBranch);
      const runtimeId = coordinator.runtimeId;
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({
                branchName: input.branch,
                worktreePath: `/repos/agents/${String(coordinator.id)}`,
                executionProjectId: project.id,
                executionRepo: {
                  kind: "git",
                  projectId: project.id,
                  repoUrl: binding.savedUrl,
                  effectiveRepoUrl: binding.repoUrl,
                  gitProvider: remote.gitProvider,
                  defaultBranch: binding.baseBranch,
                  verifiedOwner: binding.verifiedOwner,
                  readOnly: false,
                },
              })
              .where(eq(agents.id, coordinator.id));
            if (input.mode === "result")
              await ownerTx
                .update(tasks)
                .set({
                  ...executionPolicyFields({
                    ...task.executionPolicy,
                    deliveryCode: "required",
                    resultRequirement: "required",
                  }),
                  validationEffort: "off",
                })
                .where(eq(tasks.id, task.id));
            return { value: null, sources: ["agents", "tasks"] };
          }),
        ),
        [task.id],
      );
      const [state] = await ctx.db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      if (!state) throw new TRPCError({ code: "NOT_FOUND" });
      let result: { attemptId: string; effectId: string } | undefined;
      if (input.mode === "result") {
        await insertArtifact(ctx.db, {
          id: ulid(),
          taskId: task.id,
          agentId: coordinator.id,
          type: "commit",
          title: input.summary,
          refData: { branch: input.branch, sha: input.sha, message: input.summary },
        });
        const submitted = await commitResultSubmission(ctx.db, {
          taskId: task.id,
          projectId: project.id,
          coordinatorAgentId: coordinator.id,
          executionGeneration: coordinator.executionGeneration,
          expectedCycle: state.cycle,
          publicationDelaySeconds: 315360000,
          request: { commandId: `forge-e2e:${task.id}`, summary: input.summary, include: [] },
          repository: {
            kind: "repository_snapshot",
            branch: input.branch,
            headSha: input.sha,
            provider: remote.gitProvider,
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { state: "open" },
          },
        });
        const attemptId = submitted.attemptId;
        const [effect] = await ctx.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "result_publish"),
              eq(taskEffects.target, attemptId),
            ),
          );
        if (!effect) throw new Error("Publication effect missing");
        result = { attemptId, effectId: effect.id };
      }
      const pushId = result
        ? await loadCurrentPushId(ctx.db, result.effectId, "result_publish")
        : ulid();
      const effectId = await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            const [manual] = result
              ? []
              : await armOriginKeyEffects(
                  ownerTx,
                  {
                    taskId: task.id,
                    originCycle: state.cycle,
                    originKey: stableTaskEffectOriginKey("git_push", pushId),
                  },
                  preallocateEffectIntents([
                    {
                      kind: "git_push",
                      target: pushId,
                      payload: { pushId },
                      delaySeconds: 315360000,
                    },
                  ]),
                );
            const ownerEffectId = result?.effectId ?? manual?.id;
            if (!ownerEffectId) throw new Error("Missing push effect");
            const reserved = await insertGitPushRequest(ownerTx, {
              pushId,
              ownerEffectId,
              project,
              taskId: task.id,
              runtimeId,
              coordinator: { id: coordinator.id, branchName: input.branch },
              origin: result ? "publication" : "manual",
              sourceSha: input.sha,
              actorUserId: ctx.session.user.id,
            });
            if (reserved !== "inserted") throw new Error(`Fixture push reservation: ${reserved}`);
            // The fake checkout has landed; let the production owner settle the
            // reservation and perform the real repository-bound PR continuation.
            await ownerTx
              .update(gitPushRequests)
              .set({
                state: "succeeded",
                headSha: input.sha,
                completedAt: new Date(),
              })
              .where(eq(gitPushRequests.id, pushId));
            return { value: ownerEffectId, sources: [] };
          }),
        ),
        [task.id],
      );
      if (!result) {
        await rearmEffect(ctx.db, effectId);
        await runEffectSweep(ctx.db, { kinds: ["git_push"], effectIds: [effectId], limit: 1 });
        if (!input.awaitPushSettlement) return { attemptId: null, outcome: "started" as const };
        const outcome = await settleForgeManualPush(ctx.db, effectId);
        return { attemptId: null, outcome };
      }
      const { attemptId, effectId: ownerEffectId } = result;
      const reference = { projectId: project.id, taskId: task.id, attemptId, ownerEffectId };
      const frozen = await readForgePublicationProbe(ctx.db, reference);
      if (
        !frozen.expected ||
        frozen.expected.headBranch !== input.branch ||
        frozen.expected.submittedHeadSha !== input.sha
      )
        throw new Error("Exact publication snapshot missing");
      await rearmEffect(ctx.db, ownerEffectId);
      await runEffectSweep(ctx.db, {
        kinds: ["result_publish"],
        effectIds: ownerEffectId ? [ownerEffectId] : [],
        limit: 1,
      });
      const observed = await settleForgePublicationProbe(ctx.db, reference);
      const sameSnapshot = JSON.stringify(observed.expected) === JSON.stringify(frozen.expected);
      return {
        attemptId,
        expected: frozen.expected,
        outcome: sameSnapshot ? observed.outcome : ("invalid" as const),
      };
    }),
  seedForgeBranch: protectedProcedure
    .input(
      projectInput.extend({
        taskId: z.string().min(1),
        branch: z.string().min(1),
        sha: z.string().regex(/^[a-f0-9]{40}$/),
        runtimeId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)));
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const ref = { accountId: project.accountId, projectId: project.id };
      const remote = task.remoteId
        ? await readProjectRemote(ctx.db, { ...ref, id: task.remoteId })
        : await defaultProjectRemote(ctx.db, ref);
      if (!remote?.forgeRepoId) throw new TRPCError({ code: "PRECONDITION_FAILED" });
      const baseBranch = task.baseBranch ?? remote.defaultBranch;
      if (!task.remoteId) {
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
              await ownerTx
                .update(tasks)
                .set({ remoteId: remote.id, baseBranch })
                .where(and(eq(tasks.id, task.id), isNull(tasks.remoteId)));
              return { value: undefined, sources: ["tasks"] };
            }),
          ),
          [task.id],
        );
      }
      await ctx.db.insert(gitPushRequests).values({
        id: ulid(),
        taskId: task.id,
        projectId: project.id,
        runtimeId: input.runtimeId,
        coordinatorAgentId: 0,
        repoUrl: remote.repoUrl,
        forgeRepoId: remote.forgeRepoId,
        gitProvider: remote.gitProvider,
        defaultBranch: baseBranch,
        branch: input.branch,
        codeTargetEpoch: task.codeTargetEpoch,
        origin: "manual",
        timeoutSeconds: 60,
        state: "succeeded",
        headSha: input.sha,
        deadlineAt: new Date(),
        completedAt: new Date(),
      });
      await insertArtifact(ctx.db, {
        id: ulid(),
        taskId: task.id,
        type: "branch-pushed",
        title: input.branch,
        refData: {
          repository: {
            provider: remote.gitProvider,
            host: new URL(remote.repoUrl).host,
            forgeRepoId: remote.forgeRepoId,
          },
          branch: input.branch,
          sha: input.sha,
          headSha: input.sha,
          repoUrl: remote.repoUrl,
        },
      });
      return { ok: true };
    }),
};
