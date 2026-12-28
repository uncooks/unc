import { hookEndpoint } from "./legacy-authority";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { retryWhileBusy, SHARED_CONTENTION_RETRY } from "@/server/db/retry";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  hardDeletionRequests,
  projectGitRemotes,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  projectHookReconciles,
} from "@/server/db/schema";
import {
  providerDispatchLeaseSchema,
  ProviderDispatchLeaseExpired,
  type ProviderDispatchLease,
} from "@/server/db/provider-dispatch-contract";
import {
  assertConsumedRemoteHookDispatchLease,
  beginRemoteHookDispatchLease,
  consumeRemoteHookDispatchLease,
} from "@/server/db/provider-dispatch-lease";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import {
  clearExternalFailureCause,
  ExternalAdmissionSupersededError,
  withExternalCause,
} from "@/server/external-failure";
import { limitLockWaits, lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import {
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  isCommandAckLostError,
} from "@/server/runtime/command-errors";
import {
  defineDispatchPolicy,
  REMOTE_HOOK_DISPATCH_POLICY,
} from "@/server/runtime/dispatch-policy";
import {
  providerOpResultSchemas,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  runtimeCommandBodySchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import {
  SessionSupersededError,
  type SessionAuthority,
  type AppDbOrTx,
} from "@/server/runtime/session-authority";
import {
  createSendWitness,
  isLockContention,
  withUnsentDispatchContention,
} from "@/server/task-state/effects/lock-contention";
import type { Tx } from "@/server/task-state/tx";
import { checkHookActor } from "./remote-settings-lock";
import { CoverageChangedError } from "./coverage-changed-error";
import { GitProviderError, WebhookRegistrationChangedError } from "./errors";
import { assertProviderRuntime, providerError } from "./provider";
import {
  frozenRemoteHookSelection,
  lockProjectCoverage,
  lockRemoteCoverage,
  remoteHasAppDelivery,
  requireRemoteSelection,
} from "./remote-connection";
import {
  prepareRemoteHookAdmin,
  remoteHookCredential,
  remoteHookWitness,
} from "./remote-credentials";
import {
  remoteHookCredentialWitnessSchema,
  remoteHookDispatchFenceSchema,
  remoteHookOperationSchema,
  remoteHookTargetSchema,
  type RemoteHookDispatchApi,
  type RemoteHookDispatchFence,
  type RemoteHookOperation,
  type RemoteHookOperationResults,
} from "./remote-hook-contracts";
import { gateRemoteHookFailure } from "./remote-hook-failure";
import { RuntimeRequiredError, runtimeSessionSupersededError } from "./runtime-required";

type HookCommand = Extract<RuntimeCommandBody, { type: "ProviderOp" }>;
const CALL_BUDGET_MS = 20_000;
const LEASE_BUDGET_MS = CALL_BUDGET_MS + 5_000;

function withHookDispatchContention<T>(
  fence: RemoteHookDispatchFence,
  site: string,
  run: (send?: () => void) => Promise<T>,
  dispatch?: () => void,
): Promise<T> {
  const witness = createSendWitness();
  const attempt = () => withUnsentDispatchContention(site, run, dispatch, witness);
  return fence.kind === "registration" && fence.expectedEventsVersion === undefined
    ? retryWhileBusy(attempt, {
        ...SHARED_CONTENTION_RETRY,
        isBusy: (error) => !witness.sendStarted && error instanceof UnsentDispatchContentionError,
      })
    : attempt();
}

function journalOwner(fence: RemoteHookDispatchFence) {
  return fence.kind === "registration"
    ? { kind: "webhook_registration" as const, id: fence.attemptId }
    : { kind: "hook_cleanup" as const, id: fence.cleanupId, claimToken: fence.claimToken };
}

function stale(): never {
  throw Object.assign(new WebhookRegistrationChangedError(), { mutationUnsent: true });
}

function assertOperation(fence: RemoteHookDispatchFence, op: RemoteHookOperation) {
  if (
    op.expectedRepositoryId !== fence.target.forgeRepoId ||
    op.webhookUrl !== fence.callback.url ||
    (fence.target.provider === "github" && op.type === "findWebhookRegistration")
  )
    stale();
  if (
    fence.kind === "cleanup" &&
    op.type !== "deleteWebhook" &&
    op.type !== "findWebhookRegistration"
  )
    stale();
  if (fence.kind === "registration" && op.type === "deleteWebhook") stale();
}

function assertLeaseCurrentUntil(until: Date | null, nowMs: number, budgetMs = 0) {
  if (!until || until.getTime() <= nowMs + budgetMs) throw new ProviderDispatchLeaseExpired();
}

async function databaseTime(tx: Tx) {
  const result = await tx.execute<{ nowMs: number }>(sql`
    SELECT (extract(epoch from clock_timestamp()) * 1000)::float8 AS "nowMs"
  `);
  const nowMs = result.rows[0]?.nowMs;
  if (nowMs === undefined) throw new Error("Remote hook clock is unavailable");
  return nowMs;
}

/** All locks are taken in runtime, coverage, project, remote, demand, journal order after account admission. */
async function lockHookAdmission(
  tx: Tx,
  fence: RemoteHookDispatchFence,
  op: RemoteHookOperation,
  phase: "prepare" | "reserve" | "consume" | "send",
  authority?: SessionAuthority,
) {
  const { target } = fence;
  assertOperation(fence, op);
  const deletionOwned = fence.kind === "cleanup" && fence.deletionRequestId !== null;
  const coverage: Parameters<typeof lockRemoteCoverage>[2] = {
    sessionGate: authority
      ? async () => {
          await lockRuntimeAuthorityGates(tx, [authority.runtimeId], "share", { noWait: true });
          await authority.assertHeld(tx);
          await assertProviderRuntime(tx, { id: authority.runtimeId }, target.accountId);
        }
      : undefined,
    deletionOwned,
  };
  // Background work and an events upgrade leave the other work of the account running.
  const exclusive =
    deletionOwned || (fence.kind === "registration" && fence.settings !== undefined);
  if (!exclusive) await limitLockWaits(tx);
  const account = exclusive
    ? await lockRemoteCoverage(tx, target.accountId, coverage)
    : await lockProjectCoverage(tx, target.accountId, [target.projectId], coverage);
  if (fence.kind === "registration" && fence.settings) {
    try {
      await checkHookActor(tx, target, fence.settings, true);
    } catch (error) {
      if (error instanceof Error && isLockContention(error)) throw error;
      throw new CoverageChangedError();
    }
  }
  const [project] = await tx
    .select({
      accountId: projects.accountId,
      deletionStartedAt: projects.canvasDeletionStartedAt,
    })
    .from(projects)
    .where(eq(projects.id, target.projectId))
    .for("share", { noWait: true });
  if (project && project.accountId !== target.accountId) stale();
  if (!deletionOwned && project?.deletionStartedAt) stale();

  const [remote] = await tx
    .select()
    .from(projectGitRemotes)
    .where(eq(projectGitRemotes.id, target.remoteId))
    .for("share", { noWait: true });
  if (
    remote &&
    (remote.projectId !== target.projectId ||
      remote.accountId !== target.accountId ||
      remote.gitProvider !== target.provider ||
      remote.origin !== target.origin ||
      hookEndpoint(remote).repoUrl !== target.repoUrl ||
      remote.forgeRepoId !== target.forgeRepoId ||
      remote.state === "quarantined")
  )
    stale();

  if (fence.kind === "registration") {
    if (!project || remote?.state !== "attached") stale();
    if (fence.restore && op.type !== "findWebhookRegistration") {
      const restore = fence.restore;
      if (remote.webhookCutoverIntegrationId !== restore.marker) stale();
      const [demand] = await tx
        .select()
        .from(projectHookReconciles)
        .where(
          and(
            eq(projectHookReconciles.projectId, target.projectId),
            eq(projectHookReconciles.remoteId, target.remoteId),
          ),
        )
        .for("share", { noWait: true });
      if (
        demand?.claimToken !== restore.claimToken ||
        demand.demandGeneration !== restore.demandGeneration
      )
        stale();
      assertLeaseCurrentUntil(demand.claimUntil, await databaseTime(tx), CALL_BUDGET_MS);
    }

    const [attempt] = await tx
      .select({
        id: projectWebhookRegistrations.id,
        projectId: projectWebhookRegistrations.projectId,
        remoteId: projectWebhookRegistrations.remoteId,
        forgeRepoId: projectWebhookRegistrations.forgeRepoId,
        repoUrl: projectWebhookRegistrations.repoUrl,
        provider: projectWebhookRegistrations.provider,
        callbackUrl: projectWebhookRegistrations.callbackUrl,
        expectedWebhookId: projectWebhookRegistrations.expectedWebhookId,
        expectedInstalledGeneration: projectWebhookRegistrations.expectedInstalledGeneration,
        credentialWitness: projectWebhookRegistrations.credentialWitness,
        webhookId: projectWebhookRegistrations.webhookId,
        purpose: projectWebhookRegistrations.purpose,
        state: projectWebhookRegistrations.state,
        targetEventsVersion: projectWebhookRegistrations.targetEventsVersion,
        providerDispatchStartedAt: projectWebhookRegistrations.providerDispatchStartedAt,
        lastDispatchPrecedesState: sql<boolean>`coalesce(
          ${projectWebhookRegistrations.providerDispatchStartedAt} < ${projectWebhookRegistrations.updatedAt}, true)`,
      })
      .from(projectWebhookRegistrations)
      .where(eq(projectWebhookRegistrations.id, fence.attemptId))
      .for("update", { noWait: true });
    if (
      !attempt ||
      attempt.projectId !== target.projectId ||
      attempt.remoteId !== target.remoteId ||
      attempt.forgeRepoId !== target.forgeRepoId ||
      attempt.repoUrl !== target.repoUrl ||
      attempt.provider !== target.provider ||
      attempt.callbackUrl !== fence.callback.url ||
      attempt.expectedWebhookId !== fence.expectedHookId ||
      attempt.expectedInstalledGeneration !== fence.expectedInstalledGeneration ||
      !attempt.credentialWitness
    )
      stale();

    const { restore: savedRestore, ...savedCredential } = attempt.credentialWitness;
    if (
      !isDeepStrictEqual(
        remoteHookCredentialWitnessSchema.parse(savedCredential),
        fence.credentialWitness,
      )
    )
      stale();
    if (op.type === "findWebhookRegistration") {
      if (
        op.registrationId !== attempt.id ||
        attempt.purpose !== "register" ||
        attempt.state !== "unknown" ||
        attempt.webhookId !== null
      )
        stale();
      // Recovery reads only the original registrar, never the new winner.
      const current = await remoteHookCredential(
        tx,
        await frozenRemoteHookSelection(tx, target, savedCredential, target.projectId, false),
      );
      if (!isDeepStrictEqual(current.credentialWitness, savedCredential))
        throw new CoverageChangedError();
      return { fence, projectId: target.projectId, ...current };
    }
    if (
      !isDeepStrictEqual(savedRestore, fence.restore) ||
      remote.webhookId !== fence.expectedHookId ||
      remote.webhookInstalledGeneration !== fence.expectedInstalledGeneration
    )
      stale();
    if (target.provider === "github" && (await remoteHasAppDelivery(tx, target))) stale();
    if (op.type === "registerWebhook") {
      if (
        attempt.purpose !== "register" ||
        attempt.state !== "creating" ||
        attempt.webhookId !== null ||
        ((phase === "prepare" || phase === "reserve") &&
          attempt.providerDispatchStartedAt !== null) ||
        (target.provider === "gitlab"
          ? op.registrationId !== attempt.id || op.deferActivation !== true || !op.signingSecret
          : op.registrationId !== undefined || op.deferActivation === true)
      )
        stale();
    } else if (op.type === "updateWebhookEvents") {
      if (
        (phase === "prepare" || phase === "reserve") &&
        (attempt.purpose === "update"
          ? attempt.providerDispatchStartedAt !== null
          : !attempt.lastDispatchPrecedesState)
      )
        throw new ProviderDispatchLeaseExpired();
      if (attempt.state !== "ready" || attempt.webhookId !== op.webhookId) stale();
      if (attempt.purpose === "update") {
        if (
          op.disabled === true ||
          remote.webhookId !== op.webhookId ||
          remote.webhookCallbackUrl !== fence.callback.url ||
          remote.webhookRegistrarKind !== savedCredential.kind ||
          remote.webhookIntegrationId !== savedCredential.integrationId ||
          !remote.webhookInstalledGeneration ||
          remote.webhookEventsVersion !== fence.expectedEventsVersion ||
          attempt.targetEventsVersion == null ||
          attempt.targetEventsVersion <= remote.webhookEventsVersion
        )
          stale();
      } else if (target.provider !== "gitlab" || remote.webhookId === op.webhookId) stale();
    } else stale();

    const current = await remoteHookCredential(
      tx,
      await requireRemoteSelection(tx, target, "webhook_admin"),
    );
    if (!isDeepStrictEqual(current.credentialWitness, savedCredential))
      throw new CoverageChangedError();
    return { fence, projectId: target.projectId, ...current };
  }

  let parentUntil: Date | null = null;
  if (fence.deletionRequestId !== null) {
    const [request] = await tx
      .select()
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, fence.deletionRequestId))
      .for("share", { noWait: true });
    if (
      !request ||
      request.accountId !== target.accountId ||
      request.blockedReason !== null ||
      (request.claimToken ?? undefined) !== fence.deletionClaim ||
      (request.kind === "project" && account.deletionStartedAt !== null) ||
      (request.kind === "account"
        ? request.projectId !== null || !account.deletionStartedAt
        : request.projectId !== target.projectId || !project?.deletionStartedAt)
    )
      stale();
    parentUntil = request.claimUntil;
  }
  const [cleanup] = await tx
    .select()
    .from(projectHookCleanups)
    .where(eq(projectHookCleanups.id, fence.cleanupId))
    .for("update", { noWait: true });
  if (
    !cleanup ||
    cleanup.accountId !== target.accountId ||
    cleanup.remoteProjectId !== target.projectId ||
    cleanup.projectId !== (project ? target.projectId : null) ||
    (cleanup.projectId !== null && !remote) ||
    cleanup.remoteId !== target.remoteId ||
    cleanup.provider !== target.provider ||
    cleanup.repoUrl !== target.repoUrl ||
    cleanup.forgeRepoId !== target.forgeRepoId ||
    cleanup.callbackUrl !== fence.callback.url ||
    cleanup.completedAt !== null ||
    cleanup.retryGaveUpAt !== null ||
    cleanup.claimToken !== fence.claimToken ||
    cleanup.deletionRequestId !== fence.deletionRequestId ||
    !isDeepStrictEqual(
      remoteHookCredentialWitnessSchema.parse(cleanup.credentialWitness),
      fence.credentialWitness,
    )
  )
    stale();
  const nowMs = await databaseTime(tx);
  if (
    (phase === "prepare" || phase === "reserve") &&
    cleanup.providerDispatchLeaseUntil &&
    cleanup.providerDispatchLeaseUntil.getTime() >= nowMs
  )
    throw new ProviderDispatchLeaseExpired();
  assertLeaseCurrentUntil(cleanup.claimUntil, nowMs, CALL_BUDGET_MS);
  if (fence.deletionClaim) assertLeaseCurrentUntil(parentUntil, nowMs, CALL_BUDGET_MS);
  if (cleanup.retryNotBefore && cleanup.retryNotBefore.getTime() > nowMs) stale();
  if (op.type === "findWebhookRegistration") {
    // The journal reserves a namespaced synthetic hook ID; the runtime needs the bare marker.
    if (
      cleanup.registrationId !== op.registrationId ||
      cleanup.hookId !== `registration:${op.registrationId}`
    )
      stale();
  } else if (op.type === "deleteWebhook") {
    if (cleanup.registrationId !== null || cleanup.hookId !== op.webhookId) stale();
    if (
      remote?.webhookId === op.webhookId &&
      (cleanup.installedGeneration === null ||
        remote.webhookInstalledGeneration !== cleanup.installedGeneration ||
        remote.webhookCallbackUrl !== fence.callback.url ||
        remote.webhookRegistrarKind !== fence.credentialWitness.kind ||
        remote.webhookIntegrationId !== fence.credentialWitness.integrationId)
    )
      stale();
    if (
      target.provider === "github" &&
      !deletionOwned &&
      remote?.state === "attached" &&
      remote.webhookId === op.webhookId &&
      remote.webhookCutoverIntegrationId &&
      remote.webhookSecret &&
      !remote.webhookReplacementPendingAt &&
      fence.credentialWitness.kind === "git_pat" &&
      remote.webhookCredentialWitness?.kind === "git_pat" &&
      remote.webhookCredentialWitness.integrationId === fence.credentialWitness.integrationId &&
      !cleanup.providerDispatchStartedAt &&
      !cleanup.providerDispatchLeaseUntil &&
      (phase === "prepare" || phase === "reserve") &&
      !(await remoteHasAppDelivery(tx, target))
    ) {
      const current = await requireRemoteSelection(tx, target, "webhook_admin").catch(
        (error: Error) => {
          if (!(error instanceof CoverageChangedError)) throw error;
          return null;
        },
      );
      if (
        current?.anchor.kind === "pat" &&
        current.anchor.slot &&
        current.anchor.integrationId === fence.credentialWitness.integrationId
      ) {
        // Coverage can change after the job's DB-only check. Don't create a
        // dispatch high-water for a hook that the same PAT can still own.
        // An existing reservation conservatively requires normal cleanup.
        throw new ExternalAdmissionSupersededError("owner");
      }
    }
  } else stale();

  const current = await remoteHookCredential(
    tx,
    await frozenRemoteHookSelection(
      tx,
      target,
      fence.credentialWitness,
      cleanup.projectId,
      deletionOwned,
    ),
  );
  if (!isDeepStrictEqual(current.credentialWitness, fence.credentialWitness)) {
    throw new CoverageChangedError();
  }
  return {
    fence: { ...fence, credentialWitness: current.credentialWitness },
    projectId: cleanup.projectId,
    claims: { child: cleanup.claimUntil, parent: parentUntil },
    ...current,
  };
}

function commandDigest(command: RuntimeCommandBody) {
  return createHash("sha256")
    .update(JSON.stringify(runtimeCommandBodySchema.parse(command)))
    .digest("hex");
}

function operationFromCommand(command: HookCommand) {
  if (command.op.type === "deleteWebhook") {
    const { url, ...op } = command.op;
    return remoteHookOperationSchema.parse({ ...op, webhookUrl: url });
  }
  return remoteHookOperationSchema.parse(command.op);
}

const remoteHookPolicy = defineDispatchPolicy(
  REMOTE_HOOK_DISPATCH_POLICY,
  z.strictObject({
    fence: remoteHookDispatchFenceSchema,
    lease: providerDispatchLeaseSchema,
    commandDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  async ({ db, authority, command }, args, dispatch) => {
    if (
      !dispatch ||
      command?.type !== "ProviderOp" ||
      commandDigest(command) !== args.commandDigest
    )
      stale();
    const hook = command;
    const op = operationFromCommand(hook);
    const { fence, lease } = args;
    const owner = journalOwner(fence);
    if (
      !isDeepStrictEqual(lease.owner, owner) ||
      lease.accountId !== fence.target.accountId ||
      command.provider !== fence.target.provider ||
      command.repoUrl !== fence.target.repoUrl ||
      command.deadlineMs !== CALL_BUDGET_MS
    )
      stale();

    let consumed: ProviderDispatchLease | undefined;
    await withHookDispatchContention(
      fence,
      "remote hook dispatch",
      async (send) => {
        async function admit(tx: Tx, phase: "consume" | "send") {
          const admitted = await lockHookAdmission(tx, fence, op, phase, authority);
          if (
            admitted.projectId !== lease.projectId ||
            !isDeepStrictEqual(hook.token, admitted.credential.envelope) ||
            hook.authScheme !== admitted.credential.authScheme
          )
            stale();
          const expiry = admitted.credential.expiresAt;
          if (expiry && expiry.getTime() <= (await databaseTime(tx)))
            throw new CoverageChangedError();
          return "claims" in admitted ? admitted.claims : null;
        }
        // A committed consume advances the token. Retry the final fence using that
        // token, never the original reservation or a fresh command.
        const current = (consumed ??= await db.transaction(async (tx) => {
          await admit(tx, "consume");
          return consumeRemoteHookDispatchLease(tx, owner, lease, CALL_BUDGET_MS);
        }));
        await db.transaction(async (tx) => {
          const claims = await admit(tx, "send");
          await assertConsumedRemoteHookDispatchLease(tx, owner, current, CALL_BUDGET_MS);
          if (claims) {
            const now = await databaseTime(tx);
            assertLeaseCurrentUntil(claims.child, now, CALL_BUDGET_MS);
            if (fence.kind === "cleanup" && fence.deletionClaim)
              assertLeaseCurrentUntil(claims.parent, now, CALL_BUDGET_MS);
          }
          send?.();
        });
      },
      dispatch,
    );
  },
);

function preflightError(error: Error): never {
  if (error instanceof RuntimeRequiredError)
    throw new RuntimeRequiredError(error.message, { cause: error, mutationUnsent: true });
  if (error instanceof ProviderDispatchLeaseExpired)
    throw new GitProviderError(error.message, null, "deadline", {
      cause: error,
      mutationUnsent: true,
    });
  throw Object.assign(error, { mutationUnsent: true });
}

async function sendHook<Operation extends RemoteHookOperation>(
  db: AppDb,
  input: Parameters<RemoteHookDispatchApi["send"]>[1] & { operation: Operation },
): Promise<RemoteHookOperationResults[Operation["type"]]> {
  const fence = remoteHookDispatchFenceSchema.parse(input.fence);
  const operation = remoteHookOperationSchema.parse(input.operation);
  assertOperation(fence, operation);
  const target = fence.target;
  const owner = journalOwner(fence);
  const admitted = await withHookDispatchContention(fence, "remote hook preparation", () =>
    db.transaction((tx) => lockHookAdmission(tx, fence, operation, "prepare")),
  ).catch(preflightError);

  const op =
    operation.type === "deleteWebhook"
      ? {
          type: operation.type,
          webhookId: operation.webhookId,
          expectedRepositoryId: operation.expectedRepositoryId,
          url: operation.webhookUrl,
        }
      : operation;
  const command: HookCommand = {
    type: "ProviderOp",
    provider: target.provider,
    repoUrl: target.repoUrl,
    deadlineMs: CALL_BUDGET_MS,
    token: admitted.credential.envelope,
    authScheme: admitted.credential.authScheme,
    op,
  };
  const admission = await gateRemoteHookFailure(db, {
    target,
    credential: admitted.credentialWitness,
    operation: operation.type,
    owner: {
      workKind: fence.kind === "cleanup" ? "remote_hook_cleanups" : "project_webhook_registrations",
      workId: owner.id,
      projectId: admitted.projectId,
    },
  }).catch(preflightError);
  let transportInvoked = false;
  // Refused authority cannot wake a runtime. Check the owner and failure gate
  // before runtime availability so deletion can settle a definitive refusal.
  const result = await withExternalCause(admission, async () => {
    const runtime = await selectRuntimeForProviderOp(db, {
      accountId: target.accountId,
      requiredCapability: REPOSITORY_BOUND_HOOKS_CAPABILITY,
    }).catch(preflightError);
    const authority = authorityForRuntime(runtime.id);
    if (
      !authority ||
      authority.connectionId !== runtime.activeConnectionId ||
      authority.activeConnectionSeq !== runtime.activeConnectionSeq
    )
      throw runtimeSessionSupersededError(runtime.name, { mutationUnsent: true });

    const lease = await withHookDispatchContention(fence, "remote hook lease", () =>
      db.transaction(async (tx) => {
        const current = await lockHookAdmission(tx, admitted.fence, operation, "reserve");
        if (
          current.projectId !== admitted.projectId ||
          !isDeepStrictEqual(current.credential.envelope, command.token)
        )
          stale();
        return beginRemoteHookDispatchLease(
          tx,
          owner,
          {
            accountId: target.accountId,
            projectId: current.projectId,
          },
          LEASE_BUDGET_MS,
        );
      }),
    ).catch(preflightError);
    input.onReserved?.(admitted.credentialWitness);
    transportInvoked = true;
    const ack = await sendRuntimeCommand(
      runtime.id,
      command,
      CALL_BUDGET_MS + 5_000,
      authority,
      undefined,
      undefined,
      remoteHookPolicy.fence(
        { db, authority, command },
        {
          fence: admitted.fence,
          lease,
          commandDigest: commandDigest(command),
        },
      ),
    ).catch((error: Error) => {
      if (isCommandAckLostError(error))
        throw new GitProviderError(
          "Repository operation outcome is unconfirmed",
          null,
          "ambiguous",
          { cause: error },
        );
      if (error instanceof CommandPayloadTooLargeError)
        throw new GitProviderError("Repository operation payload is too large", null, "invalid", {
          cause: error,
          mutationUnsent: true,
        });
      if (error instanceof CommandNotDispatchedError || error instanceof SessionSupersededError)
        throw new RuntimeRequiredError(undefined, { cause: error, mutationUnsent: true });
      if (error instanceof CommandAckRejectedError) {
        const unsent =
          error.ackError === "secret_unavailable" ||
          error.errorCode === "redaction_capacity_exceeded";
        throw new GitProviderError(
          "Repository operation was rejected",
          null,
          unsent ? "transient" : "ambiguous",
          {
            cause: error,
            mutationUnsent: unsent,
          },
        );
      }
      // Only typed socket-owner refusals are proof; an unexpected bridge
      // failure cannot certify that no provider mutation was sent.
      if (
        error instanceof GitProviderError ||
        error instanceof RuntimeRequiredError ||
        error instanceof ProviderDispatchLeaseExpired ||
        error instanceof AccountDeletionStartedError ||
        error instanceof UnsentDispatchContentionError
      )
        return preflightError(error);
      throw new GitProviderError("Repository operation outcome is unconfirmed", null, "ambiguous", {
        cause: error,
      });
    });
    const parsed = providerOpResultSchemas[operation.type].safeParse(ack.result);
    if (!parsed.success)
      throw new GitProviderError("Repository operation outcome is unconfirmed", null, "ambiguous");
    if (!parsed.data.ok) {
      const error = providerError(parsed.data.error, target.provider, op);
      if (
        (operation.type === "deleteWebhook" || operation.type === "findWebhookRegistration") &&
        error.statusCode === 404
      )
        throw new GitProviderError("Bound webhook absence is unconfirmed", null, "ambiguous", {
          cause: error,
          wireDetail: error.wireDetail,
          wireProvider: error.wireProvider,
          mutationUnsent: error.mutationUnsent,
        });
      throw error;
    }
    if (
      operation.type === "deleteWebhook" &&
      parsed.data.value &&
      "notFound" in parsed.data.value &&
      parsed.data.value.notFound === true
    )
      throw new GitProviderError("Bound webhook absence is unconfirmed", null, "ambiguous");
    return parsed.data.value;
  }).catch((error: Error) => {
    if (!transportInvoked) Object.assign(error, { mutationUnsent: true });
    throw error;
  });
  // Failure bookkeeping cannot erase an acknowledged provider result.
  await clearExternalFailureCause(db, admission).catch(() => {
    console.warn("[remote-hook] Could not clear the acknowledged operation's retry episode");
  });
  return result as RemoteHookOperationResults[Operation["type"]];
}

/** Server-only transport; callers must retain their journal owner through settlement. */
export const remoteHookDispatch: RemoteHookDispatchApi = {
  prepare: prepareRemoteHookAdmin,
  send: sendHook,
};

/** @public DB-only reach/rearm hint. No journal change and no I/O authorization. */
export async function resolveRemoteHookCleanupWitness(
  db: AppDbOrTx,
  row: typeof projectHookCleanups.$inferSelect,
) {
  const credential = remoteHookCredentialWitnessSchema.safeParse(row.credentialWitness);
  const target = remoteHookTargetSchema.safeParse({
    accountId: row.accountId,
    projectId: row.remoteProjectId,
    remoteId: row.remoteId,
    provider: row.provider,
    repoUrl: row.repoUrl,
    origin: URL.parse(row.repoUrl)?.origin,
    forgeRepoId: row.forgeRepoId,
  });
  if (!credential.success || !target.success || row.completedAt !== null) return null;
  const selection = await frozenRemoteHookSelection(
    db,
    target.data,
    credential.data,
    row.projectId,
    row.deletionRequestId !== null,
  );
  return selection && isDeepStrictEqual(remoteHookWitness(selection.anchor), credential.data)
    ? credential.data
    : null;
}
