import type { AppDb } from "@/server/db/client";
import { managerKindSql } from "@/lib/manager-task";
import { not } from "drizzle-orm";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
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
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ulid } from "ulid";
import { computeLast4, gitTransportTokenBinding, sealSecret } from "@/lib/sealed-secret";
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
  projects,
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
  integrationReceipts,
  taskInputMailbox,
  taskStates,
  taskSubscriptions,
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
  forgeTagConfirmations,
  prReconciles,
  codeOwnershipRecords,
} from "@/server/db/schema";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import { insertArtifact } from "@/server/engine/artifacts";
import { manualSignUp } from "@/server/auth/manual-signup";
import { brokerFor } from "@/server/kbs/key-broker";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";

import { forgeCoordinatesSchema, forgeHostSchema } from "@/server/integrations/forge/contracts";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import {
  productionTaskEntityMutationBoundary,
  publishWorkflowChanged,
} from "@/server/engine/user-signals";
import { lockWorkflowForKind } from "@/server/engine/workflow-kind";
import { lockRuntimeForRouting } from "@/server/engine/runtime-dispatchability";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { executionPolicyFields } from "@/lib/task-policy";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { GitProviderError } from "@/server/git/errors";
import { PullRequestStageError } from "@/server/engine/push";
import { createGitProviderForProject } from "@/server/git/provider";
import { resolveTaskState } from "@/server/task-state/resolve";
import { applyGitPushOutcome } from "@/server/engine/git-push-requests";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import { assertExplicitRuntimeEligible } from "@/server/trpc/access";
import { claimDueRows, executeDueWorkItem } from "@/server/scheduler/due-work";
import { createForgeCiHeadJob, forgeCiColumns } from "@/server/integrations/forge/ci-settle";
import {
  createForgeTagConfirmationJob,
  forgeTagConfirmationColumns,
} from "@/server/integrations/forge/tag-confirmation";
import {
  createPrReconcileJob,
  prReconcileColumns,
  createCiDemandTransferJob,
  ciReconcileColumns,
  createMergeabilityRecheckJob,
  mergeabilityRecheckColumns,
} from "@/server/scheduler/due-work-jobs";
import { protectedProcedure } from "@/server/trpc/init";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import { assertForgeE2eGate, registerForgeE2eOrigin } from "./forge-network";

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
        id: projects.id,
        provider: projects.gitProvider,
        repoUrl: projects.repoUrl,
        forgeRepoId: projects.forgeRepoId,
      })
      .from(projects)
      .where(eq(projects.id, projectId)),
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
        selfHostedGitlab: z.literal(true).optional(),
        workflowId: z.string().min(1),
        runtimeId: z.string().min(1),
        installationId: z.number().int().positive(),
        fixtureOrigin: z.url(),
        repoPath: z.string().regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/),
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
      if (integrationId) {
        registerForgeE2eOrigin(input.installationId, input.fixtureOrigin);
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
        await ctx.db.insert(accountIntegrations).values({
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
          },
          coverage: [{ repoId: "7", fullName: input.repoPath, key: input.repoPath.toLowerCase() }],
        });
        await ctx.db.insert(accountIntegrationProjects).values({
          accountId: project.accountId,
          projectId: project.id,
          accountIntegrationId: integrationId,
        });
      }
      await ctx.db
        .update(projects)
        .set({
          repoUrl,
          gitProvider: input.provider,
          forgeRepoId: "7",
          defaultBranch: "main",
          webhookId: useApp ? null : "9",
          webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
          webhookSecret: !useApp
            ? encryptAppSecret(
                { table: "projects", column: "webhook_secret_ciphertext", rowId: project.id },
                FORGE_E2E_SECRET,
              )
            : null,
        })
        .where(eq(projects.id, project.id));
      if (!useApp) {
        const key = await (await brokerFor(ctx.db, project.accountId)).publicKey(project.accountId);
        const token = "forge-fixture-token-not-a-credential";
        await ctx.db.transaction(async (tx) =>
          putSealedSecret(tx, {
            accountId: project.accountId,
            scope: "project",
            scopeId: project.id,
            name: SECRET_NAMES.gitToken,
            envelope: await sealSecret(
              key.publicKey,
              key.kid,
              token,
              gitTransportTokenBinding(repoUrl),
            ),
            last4: computeLast4(token),
          }),
        );
      }
      await ctx.db.insert(credentialAccounts).values({
        id: randomUUID(),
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
        repoId: "7",
        installationId: input.installationId,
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
        const repo = project.repoUrl ? new URL(project.repoUrl) : null;
        if (
          input.provider !== "gitlab" ||
          project.gitProvider !== "gitlab" ||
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
        userId,
      });
      return { userId };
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
            .select({ taskId: taskInputMailbox.taskId, message: taskInputMailbox.payload })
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
          id: forgeTagConfirmations.id,
          outcome: forgeTagConfirmations.outcome,
          tag: forgeTagConfirmations.tag,
        })
        .from(forgeTagConfirmations)
        .where(eq(forgeTagConfirmations.accountId, project.accountId)),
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
  /** Applied forge core state facts for one provider event; application deletes their inbox rows. */
  inspectForgeStateReceipts: protectedProcedure
    .input(projectInput.extend({ event: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const provider = project.gitProvider;
      if (
        (provider !== "github" && provider !== "gitlab") ||
        !project.repoUrl ||
        !project.forgeRepoId
      )
        return [];
      const host = forgeHostSchema.parse(new URL(project.repoUrl).host);
      // Core fact occurrence keys start with the repository and provider event,
      // so PAT and App copies of one repository's facts both match.
      const prefix = `${JSON.stringify([host, project.forgeRepoId, `core:${input.event}`]).slice(0, -1)},`;
      return ctx.db
        .select({
          id: integrationReceipts.id,
          decision: integrationReceipts.decision,
          reason: integrationReceipts.reason,
        })
        .from(integrationReceipts)
        .where(
          and(
            eq(integrationReceipts.accountId, project.accountId),
            eq(integrationReceipts.provider, provider),
            eq(integrationReceipts.eventClass, "provider_state_fact"),
            sql`starts_with(${integrationReceipts.occurrenceId}, ${prefix})`,
          ),
        )
        .orderBy(asc(integrationReceipts.id));
    }),
  probeForgeRepositoryReads: protectedProcedure
    .input(projectInput)
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const provider = await createGitProviderForProject(ctx.db, {
        projectId: input.projectId,
        actor: null,
      });
      const operations = [
        ["getPullRequest", () => provider.getPullRequestStatus({ number: 1 })],
        ["getPullRequestTarget", () => provider.getPullRequestTarget({ number: 1 })],
        [
          "readCommitChecks",
          () => provider.readCommitChecks({ sha: "a".repeat(40), pullRequestNumber: 1 }),
        ],
        ["readFailedJobDetails", () => provider.getCheckRunDetails("201")],
        ["listCiJobArtifacts", () => provider.listCiJobArtifacts("201")],
        [
          "uploadCiArtifacts",
          () =>
            provider.uploadCiArtifacts({
              id: "201",
              scope: "run:13",
              artifactIds: ["41"],
              uploadUrl: "https://uploads.invalid/api/ci-artifact-upload/probe",
              filename: "ci-artifacts-run-13.zip",
              maxBytes: 1024,
            }),
        ],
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
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (input.ciRecoveryOnly) {
        await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
        // Only the production recovery job gets a bounded clock advance; ingress clocks stay real.
        const now = new Date(Date.now() + 11 * 60_000);
        const job = createForgeCiHeadJob(ctx.db);
        const recovered = await claimDueRows(ctx.db, {
          ...forgeCiColumns,
          limit: 8,
          now,
          leaseMs: 300_000,
          extraPredicate: and(
            eq(forgeCiHeadStates.accountId, project.accountId),
            sql`${project.id} = ANY(${forgeCiHeadStates.projectIds})`,
          ),
        });
        for (const row of recovered) await executeDueWorkItem(job, row);
        return { processed: 0, ci: 0, tags: 0, prs: 0, recovered: recovered.length };
      }
      const rows = await ctx.db
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInboxDeliveries.accountId, project.accountId),
            eq(integrationInboxDeliveries.status, "pending"),
          ),
        )
        .limit(32);
      for (const row of rows) await processIntegrationDelivery(ctx.db, row.id);
      // Advance only the fixture's bounded demand through real claims/run/completion.
      const now = new Date(Date.now() + 40_000);
      const ciJob = createForgeCiHeadJob(ctx.db);
      const ciRows = await claimDueRows(ctx.db, {
        ...forgeCiColumns,
        limit: 8,
        now,
        leaseMs: 180_000,
        extraPredicate: and(
          eq(forgeCiHeadStates.accountId, project.accountId),
          sql`${project.id} = ANY(${forgeCiHeadStates.projectIds})`,
        ),
      });
      for (const row of ciRows) await executeDueWorkItem(ciJob, row);
      const tagJob = createForgeTagConfirmationJob(ctx.db);
      const tagRows = await claimDueRows(ctx.db, {
        ...forgeTagConfirmationColumns,
        limit: 8,
        now,
        leaseMs: 90_000,
        extraPredicate: and(
          eq(forgeTagConfirmations.accountId, project.accountId),
          sql`${forgeTagConfirmations.authority}->'repository'->>'id' = ${project.forgeRepoId}`,
        ),
      });
      for (const row of tagRows) {
        const item = { row, now };
        await executeDueWorkItem(tagJob, item);
      }
      const prJob = createPrReconcileJob(ctx.db);
      const prRows = await claimDueRows(ctx.db, {
        ...prReconcileColumns,
        limit: 8,
        now,
        leaseMs: 180_000,
        extraPredicate: eq(prReconciles.projectId, project.id),
      });
      for (const row of prRows) await executeDueWorkItem(prJob, { row, now });
      const mergeabilityJob = createMergeabilityRecheckJob(ctx.db);
      const mergeabilityRows = await claimDueRows(ctx.db, {
        ...mergeabilityRecheckColumns,
        limit: 8,
        now,
        leaseMs: 180_000,
        extraPredicate: inArray(
          artifacts.taskId,
          ctx.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, project.id)),
        ),
      });
      for (const row of mergeabilityRows) await executeDueWorkItem(mergeabilityJob, { row, now });
      const recoveryJob = createCiDemandTransferJob(ctx.db);
      const recoveryRows = await claimDueRows(ctx.db, {
        ...ciReconcileColumns,
        limit: 8,
        now,
        leaseMs: 300_000,
        extraPredicate: inArray(
          artifacts.taskId,
          ctx.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, project.id)),
        ),
      });
      for (const row of recoveryRows) await executeDueWorkItem(recoveryJob, { row, now });
      return {
        processed: rows.length,
        ci: ciRows.length,
        tags: tagRows.length,
        prs: prRows.length,
        mergeability: mergeabilityRows.length,
        recovered: recoveryRows.length,
      };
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
        ...forgeCoordinatesSchema.parse(origin.coordinates),
        number: 99,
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
              coordinates,
              privacy: "public",
              ownerUserId: null,
              side: false,
              result: true,
              lifecycleSeq: 0,
              logicalKey: channelLogicalKey({
                provider: origin.provider,
                kind: origin.kind,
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
        sourceId: z.uuid(),
        destinationId: z.uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertForgeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      const [attempt] = task
        ? await ctx.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.taskId, task.id))
            .orderBy(sql`${resultAttempts.attemptNumber} desc`)
            .limit(1)
        : [];
      if (!task || !attempt) throw new TRPCError({ code: "NOT_FOUND" });

      return ctx.db.transaction(async (tx) => {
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
          destinationChannelIds: [input.destinationId],
          idempotencyKey: `forge-share:${attempt.id}`,
        });
        const op = await enqueueDisclosureOutbox(tx, {
          subject: { taskId: task.id, channelId: input.destinationId },
          op: "result_card",
          payload: {
            op: "result_card",
            phase: "review",
            attemptId: attempt.id,
            text: attempt.summary,
          },
          actor: { kind: "system" },
          idempotencyKey: `forge-share:${grant.id}`,
          disclosure: { grantId: grant.id, generation: grant.generation },
        });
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
      if (!task || !coordinator?.runtimeId || !project.repoUrl || !project.gitProvider)
        throw new TRPCError({ code: "PRECONDITION_FAILED" });
      await assertExplicitRuntimeEligible(
        ctx.db,
        coordinator.runtimeId,
        project.accountId,
        ctx.session.user.id,
      );
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({ branchName: input.branch })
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
      let ownerEffectId: string | null = null;
      let pushId = ulid();
      let attemptId: string | null = null;
      if (input.mode === "result") {
        await insertArtifact(ctx.db, {
          id: ulid(),
          taskId: task.id,
          agentId: coordinator.id,
          type: "commit",
          title: input.summary,
          refData: { branch: input.branch, sha: input.sha, message: input.summary },
        });
        const [state] = await ctx.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, task.id));
        if (!state) throw new TRPCError({ code: "NOT_FOUND" });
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
            provider: project.gitProvider,
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { state: "open" },
          },
        });
        attemptId = submitted.attemptId;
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
        ownerEffectId = effect.id;
        pushId = await loadCurrentPushId(ctx.db, effect.id, "result_publish");
      }
      const [push] = await ctx.db
        .insert(gitPushRequests)
        .values({
          id: pushId,
          taskId: task.id,
          projectId: project.id,
          runtimeId: coordinator.runtimeId,
          coordinatorAgentId: coordinator.id,
          repoUrl: project.repoUrl,
          forgeRepoId: project.forgeRepoId,
          gitProvider: project.gitProvider,
          defaultBranch: project.defaultBranch ?? "main",
          branch: input.branch,
          codeTargetEpoch: task.codeTargetEpoch,
          origin: input.mode === "result" ? "publication" : "manual",
          ownerEffectId,
          timeoutSeconds: 60,
          state: "succeeded",
          headSha: input.sha,
          deadlineAt: new Date(),
          completedAt: new Date(),
        })
        .returning();
      if (!push) throw new Error("Succeeded push missing");
      if (input.mode === "push") {
        try {
          return { attemptId, outcome: await applyGitPushOutcome(ctx.db, push) };
        } catch (error) {
          const cause = error instanceof PullRequestStageError ? error.cause : error;
          if (
            cause instanceof GitProviderError &&
            cause.errorClass === "repository_identity_mismatch"
          )
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "Repository identity mismatch",
            });
          throw error;
        }
      }
      if (!attemptId || !ownerEffectId) throw new Error("Exact publication owner missing");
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
      if (!project.repoUrl || !project.gitProvider || !project.forgeRepoId)
        throw new TRPCError({ code: "PRECONDITION_FAILED" });
      await ctx.db.insert(gitPushRequests).values({
        id: ulid(),
        taskId: task.id,
        projectId: project.id,
        runtimeId: input.runtimeId,
        coordinatorAgentId: 0,
        repoUrl: project.repoUrl,
        forgeRepoId: project.forgeRepoId,
        gitProvider: project.gitProvider,
        defaultBranch: "main",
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
            provider: project.gitProvider,
            host: new URL(project.repoUrl).host,
            forgeRepoId: project.forgeRepoId,
          },
          branch: input.branch,
          sha: input.sha,
          headSha: input.sha,
          repoUrl: project.repoUrl,
        },
      });
      return { ok: true };
    }),
};
