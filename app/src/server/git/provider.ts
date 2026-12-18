import { restarting, boundWait } from "@/server/git/forge-recovery";
import {
  maintenanceMode,
  maintenanceRead,
  maintenanceReadSchema,
  scopedProviderSend,
} from "@/server/runtime/maintenance";
import {
  pinnedCallSchema,
  validatePinnedCall,
  type PinnedCall,
} from "@/server/engine/results/pinned-publication-fence";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { PINNED_PR_POLICY } from "@/server/runtime/dispatch-policy";
import { PINNED_PUBLICATION_CAPABILITY } from "@/server/runtime/protocol";
import { lockBranchTarget } from "./remote-settings-lock";
import { remoteAnchorSchema } from "./remote-credential-contract";
import { historicalReadSchema, lockHistoricalRead, type HistoricalRead } from "./historical-read";
import {
  setupActorSchema,
  lockSetupDispatch,
  lockRemoteSetupDispatch,
  type SetupActor,
} from "./setup-actor";
import { TRPCError } from "@trpc/server";
import {
  baseBranchProvisionPayloadSchema,
  boundBaseProvisionSource,
  type BaseBranchProvisionPayload,
} from "@/lib/task-state/first-start-provision";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  createSendWitness,
  withUnsentDispatchContention,
  withUnsentDispatchContentionRetry,
  type SendWitness,
} from "@/server/task-state/effects/lock-contention";
import { withLockSite } from "@/server/db/error";
import { LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { currentProviderSendBinder, runProviderSend } from "./provider-send-binder";
import { ensureProjectRepositoryId } from "./probe-repository";
import { ProjectRepositoryMismatchError, ProviderCredentialBindingError } from "./errors";
import {
  assertRequest,
  requestFenceSchema,
  type RequestFence,
} from "@/server/integrations/forge/request-fence";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { forgeCheckpointSchema } from "@/server/integrations/forge/outbox-reconcile";
import {
  leaseCurrentEffectProviderAttempt,
  providerEffectOwnsDispatch,
} from "@/server/task-state/effects/provider-dispatch";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  ProjectDeletionStartedError,
  lockNormalWorkProjects,
} from "@/server/db/normal-work-authority";
import {
  ProviderDispatchLeaseExpired,
  providerDispatchLeaseSchema,
  PROVIDER_DISPATCH_MARGIN_MS,
  type ProviderDispatchLease,
  type ProviderDispatchOwner,
} from "@/server/db/provider-dispatch-contract";
import {
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
  assertNormalProviderDispatch,
  assertProviderDispatchLease,
  providerDispatchSignal,
} from "@/server/db/provider-dispatch-lease";
export {
  registerGitProviderHooks,
  notifyCiObserved,
  type CiObservedInput,
  type GitProviderHooks,
} from "./ci-observation";
import { forgeWireIdSchema } from "@/server/git/forge-schemas";
import {
  forgeFrozenAuthoritySchema,
  type ForgeFrozenAuthority,
} from "@/server/integrations/forge/contracts";
import {
  prepareForgeConnectionFence,
  revalidateForgeConnection,
} from "@/server/integrations/forge/authority";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { dispatchPolicySchema } from "@/server/runtime/dispatch-policy-schema";
import {
  defineDispatchPolicy,
  executeDispatchOwnerPolicy,
  type DispatchPolicy,
} from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { resolveProjectRepositoryId } from "@/server/git/connection";
import { CoverageChangedError } from "@/server/git/connection";
import { WebhookRegistrationChangedError } from "@/server/git/errors";
import {
  ciReadFenceSchema,
  assertCiRead,
  type CiReadFence,
} from "@/server/integrations/forge/ci-pinned-fence";
import {
  lockRemoteCoverage,
  finishRemoteFence,
  currentRemoteSelection,
  type RemoteAnchor,
} from "./remote-connection";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { accountKeys } from "@/server/db/schema";
import {
  providerOperationSchema,
  runtimeCommandBodySchema,
  type RuntimeCommandBody,
  PINNED_GITLAB_CI,
  SCOPED_GITLAB_CI,
  providerOperationCapability,
  BRANCH_RULE_CREDENTIALS_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";
import {
  assertWebhookRegistrationFence,
  type WebhookRegistrationFence,
} from "@/server/git/webhook-registration";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { bindingMatches, gitTransportTokenBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import {
  accounts,
  projects,
  runtimes,
  resultMemberMergeCommands,
  integrationOutbox,
  projectHookCleanups,
  tasks,
  taskStates,
  taskEffects,
} from "@/server/db/schema";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";
import {
  isSameProjectRepository,
  requireReadyRepo,
  connectionProjectSelection,
  projectRepoSelection,
} from "@/server/engine/repo";
import { assertCoverageFence } from "@/server/git/connection";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import {
  GitProviderError,
  FrozenForgeAuthorityStaleError,
  GitProviderMergeRacedError,
  GitProviderMergeRefusedError,
  GitProviderMergeTargetChangedError,
  GitProviderRateLimitedError,
  WebhookAdminUnavailableError,
} from "@/server/git/errors";

import {
  RuntimeRequiredError,
  runtimeDispatchRefusal,
  runtimeSessionSupersededError,
} from "@/server/git/runtime-required";
import type * as Types from "@/server/git/provider-types";
import {
  readProjectPat,
  resolveGitCredential,
  resolveGitCredentialForSnapshot,
  validateGitCredentialEnvelope,
  type GitActor,
  type GitCredentialOp,
  type GitCredentialOperation,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  runtimeHasCapability,
  authorityForRuntime,
  localReadySessions,
  localRuntimePresence,
  CommandAckLostError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
} from "@/server/runtime/connection";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import {
  effectiveGitRepoUrl,
  parseGitHubRepoUrl,
  parseGitLabRepoUrl,
  sameRepositoryUrl,
} from "@/server/git/repo-url";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  providerOpResultSchemas,
  type GitlabProjectsCursor,
  type ProviderOperation,
  type providerOpErrorSchema,
} from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Budget of one GitHub branch-policy evidence read, inventory included. */
export const BRANCH_POLICY_EVIDENCE_BUDGET_MS = 8_000;

export type { GitProvider } from "@/server/git/provider-types";
export { RuntimeRequiredError } from "@/server/git/runtime-required";

type ProviderError = z.infer<typeof providerOpErrorSchema>;
/** A claimed `project_hook_cleanups` row whose delete this provider dispatches. */
export interface HookCleanupLeaseOwner {
  id: string;
  claimToken: string;
  projectId: string | null;
  /**
   * Hard deletion's own teardown of the project's hooks. It runs after the
   * deletion clock refuses normal provider work and sends under its live
   * cleanup claim instead of a dispatch lease: the claimed row stays
   * incomplete, and the deletion's final transaction deletes nothing until
   * every one of the project's cleanup rows has completed.
   */
  deletion?: boolean;
}
interface ProviderSnapshot {
  probeOwner?: DispatchPolicy;
  reply?: boolean;
  replyDeletion?: { requestId: string; token: string };
  ciRead?: CiReadFence | RequestFence;
  remote?: RemoteAnchor;
  publication?: PinnedCall;
  baseProvision?: { taskId: string; recipe: BaseBranchProvisionPayload };
  setupActor?: SetupActor;
  frozenForgeAuthority?: ForgeFrozenAuthority;
  webhookFence?: WebhookRegistrationFence;
  hookCleanup?: HookCleanupLeaseOwner;
  accountId: string;
  provider: "github" | "gitlab";
  repoUrl: string;
  taskId?: string;
  projectId?: string;
  forgeRepoId?: string | null;
  resolve: (
    op: GitCredentialOp,
    operation: GitCredentialOperation,
    fresh: boolean,
    targetKind?: "issue" | "pr",
  ) => Promise<ResolvedGitCredential>;
  onCredentialUsed?: (op: ProviderOperation, credential: ResolvedGitCredential) => void;
  verificationEnvelope?: SealedEnvelope;
}
interface DeadlineOptions {
  resultFeatures?: ("missing_commit" | "component_detail")[];
  /** Read-only reconciliation cannot borrow an effect lease for provider mutation. */
  readOnly?: boolean;
  /** Historical links fall back to text instead of waiting for dispatch admission. */
  historicalRead?: HistoricalRead;
  /** Internal existing-journal lease; provenance is revalidated beside the actual socket. */
  dispatchLease?: ProviderDispatchLease;
  deadlineAt?: number;
  signal?: AbortSignal;
}

function credentialOp(op: ProviderOperation): GitCredentialOp {
  switch (op.type) {
    case "pushBranch":
    case "createPullRequest":
    case "updatePullRequest":
    case "mergePullRequest":
    case "request_reviewers":
    case "postComment":
    case "updateComment":
    case "deleteComment":
    case "addReaction":
    case "removeReaction":
      return "provider_write";
    case "findWebhookRegistration":
    case "registerWebhook":
    case "updateWebhookEvents":
    case "deleteWebhook":
      return "webhook_admin";
    default:
      return "provider_read";
  }
}

export function providerError(
  error: ProviderError,
  provider: GitProviderError["wireProvider"],
  op: ProviderOperation,
): GitProviderError {
  const unconfirmedMergeStatus =
    provider === "github" &&
    op.type === "mergePullRequest" &&
    error.class === "merge_refused" &&
    error.httpStatus === 409 &&
    error.diagnostic === undefined;
  // Reject JSON container prefixes, including in truncated diagnostics.
  const diagnostic =
    error.diagnostic &&
    !/^\s*(?:\{\s*["}]|\[\s*(?:\{|"|\[|\]|-?\d|true\b|false\b|null\b))/.test(error.diagnostic)
      ? error.diagnostic
      : undefined;
  const wire = {
    wireProvider: provider,
    wireDetail: {
      providerClass: error.class,
      ...(!unconfirmedMergeStatus && error.httpStatus !== undefined
        ? { httpStatus: error.httpStatus }
        : {}),
      ...(diagnostic !== undefined ? { message: diagnostic } : {}),
    },
    mutationUnsent: error.unsent === true,
  };
  const publicCode = unconfirmedMergeStatus ? "unknown" : error.publicCode;
  if (error.class === "rate_limited")
    return new GitProviderRateLimitedError(
      error.message,
      error.httpStatus ?? 429,
      publicCode,
      wire,
    );
  if (error.class === "redaction_capacity_exceeded")
    return new GitProviderError("runtime redaction registry is full", 400, error.class, wire);
  if (error.class === "merge_raced") {
    return new GitProviderMergeRacedError(
      error.message,
      error.httpStatus ?? 409,
      diagnostic ?? null,
      publicCode,
      wire,
    );
  }
  if (error.class === "merge_target_changed")
    return new GitProviderMergeTargetChangedError(error.message, wire);
  if (error.class === "merge_refused") {
    return new GitProviderMergeRefusedError(
      error.message,
      error.httpStatus ?? 409,
      diagnostic ?? null,
      publicCode,
      wire,
    );
  }
  const defaults = {
    create_refused: 422,
    repository_identity_mismatch: null,
    not_found: 404,
    unauthorized: 401,
    forbidden: 403,
    conflict: 409,
    rate_limited: 429,
    transient: 503,
    deadline: 408,
    invalid: 400,
    ambiguous: null,
  };
  return new GitProviderError(
    error.message,
    error.httpStatus ?? defaults[error.class],
    error.class,
    { publicCode, ...wire },
  );
}

class ProviderCredentialRetryError extends Error {}

/** Local admission expired before the socket write, not a provider timeout. */
function unsentProviderDeadline(message: string): GitProviderError {
  return new GitProviderError(message, null, "deadline", { mutationUnsent: true });
}

/** Only ciphertext crosses the control plane's provider boundary. */
export class RuntimeGitProvider implements Types.GitProvider, Types.ForgeRuntimeProvider {
  readonly mergeMutationSemantics = "state_reconciled" as const;
  constructor(
    private readonly db: AppDbOrTx,
    private readonly snapshot: ProviderSnapshot,
    private readonly defaults: DeadlineOptions = {},
  ) {}

  get repository(): Readonly<
    Pick<ProviderSnapshot, "accountId" | "provider" | "repoUrl" | "forgeRepoId">
  > {
    const { accountId, provider, repoUrl, forgeRepoId } = this.snapshot;
    return { accountId, provider, repoUrl, forgeRepoId };
  }

  private resolveOperationCredential(op: ProviderOperation, fresh: boolean) {
    if (op.type === "verifyGitPatRepository" && !this.snapshot.remote) {
      const { verificationEnvelope, provider } = this.snapshot;
      if (!verificationEnvelope)
        throw new GitProviderError("Git PAT verification requires a sealed token", null, "invalid");
      return Promise.resolve<ResolvedGitCredential>({
        envelope: verificationEnvelope,
        authScheme: provider === "github" ? "github_token" : "gitlab_private_token",
        principal: "pat",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      });
    }
    const targetKind =
      op.type === "listForgeItems" || op.type === "readForgeItem"
        ? op.targetKind
        : "target" in op
          ? op.target.kind
          : undefined;
    return this.snapshot.resolve(credentialOp(op), op.type, fresh, targetKind);
  }

  private async run<T>(
    op: ProviderOperation,
    schema: z.ZodType<{ ok: true; value: T } | { ok: false; error: ProviderError }>,
    options: DeadlineOptions = {},
    budgetMs = 20_000,
  ): Promise<T> {
    const remote = this.snapshot.remote;
    if (remote) {
      if (
        this.snapshot.accountId !== remote.accountId ||
        this.snapshot.repoUrl !== remote.repoUrl ||
        this.snapshot.provider !== remote.provider ||
        this.snapshot.forgeRepoId !== remote.forgeRepoId ||
        (this.snapshot.projectId ?? null) !== remote.projectId
      )
        throw new CoverageChangedError();
      if (this.snapshot.publication) {
        if (
          remote.purpose !== "publication" ||
          this.snapshot.baseProvision ||
          this.snapshot.setupActor
        )
          throw new CoverageChangedError();
      } else if (this.snapshot.baseProvision) {
        if (this.snapshot.setupActor) throw new CoverageChangedError();
        checkBaseProvisionOperation(remote, this.snapshot.baseProvision.recipe, op);
      } else
        checkRemoteOperation(
          remote,
          op,
          this.snapshot.setupActor,
          this.snapshot.ciRead,
          maintenanceRead(),
          this.snapshot.reply,
        );
    }
    const witness = createSendWitness();
    return withUnsentDispatchContention(
      "provider preparation",
      async () => {
        const binder = currentProviderSendBinder();
        if (this.snapshot.publication || !binder?.tracks(op.type))
          return this.runUntracked(op, schema, options, budgetMs, witness);
        await binder.prepare?.(op.type);
        const credential = await this.resolveOperationCredential(op, false);
        return this.runUntracked(op, schema, options, budgetMs, witness, credential);
      },
      undefined,
      witness,
    ).catch((error: Error) => {
      if (!witness.sendStarted) {
        if (error instanceof RuntimeRequiredError)
          throw new RuntimeRequiredError(error.message, { cause: error, mutationUnsent: true });
        // Credential issuance and other typed preparation refusals cannot
        // have sent the intended provider operation. Preserve their subtype.
        if (error instanceof GitProviderError) throw Object.assign(error, { mutationUnsent: true });
      }
      throw error;
    });
  }

  private async runUntracked<T>(
    op: ProviderOperation,
    schema: z.ZodType<{ ok: true; value: T } | { ok: false; error: ProviderError }>,
    options: DeadlineOptions = {},
    budgetMs: number,
    witness: SendWitness,
    initialCredential?: ResolvedGitCredential,
  ): Promise<T> {
    options = {
      ...this.defaults,
      ...options,
      readOnly: this.defaults.readOnly === true ? true : options.readOnly,
    };
    if (options.readOnly && credentialOp(op) !== "provider_read")
      throw new GitProviderError("Read-only provider attempt cannot mutate", null, "forbidden");
    const nonWaiting =
      restarting() || providerEffectOwnsDispatch(this.db) || currentProviderSendBinder()?.nonWaiting
        ? true
        : undefined;
    options.dispatchLease ??= await leaseCurrentEffectProviderAttempt(this.db, budgetMs);
    // The runtime receives a relative call budget before the socket fence starts.
    // Reserve admission time on leases we own without relaxing a caller's lease.
    options.dispatchLease ??= await this.leaseWebhookAdministration(
      budgetMs + (nonWaiting ? 0 : LOCK_TIMEOUT_CONTENTION_RETRY.budgetMs),
    );
    if (options.dispatchLease) {
      const leaseSignal = await providerDispatchSignal(this.db, options.dispatchLease);
      options.signal = options.signal
        ? AbortSignal.any([options.signal, leaseSignal])
        : leaseSignal;
    }
    const pinnedCapability =
      this.snapshot.ciRead && this.snapshot.provider === "gitlab" ? SCOPED_GITLAB_CI : undefined;
    const deadlineAt = Math.min(options.deadlineAt ?? Infinity, Date.now() + budgetMs);
    const forgeCapability =
      this.snapshot.remote && !this.snapshot.ciRead ? remoteForgeReadCapability(op) : undefined;
    const operationCapability = forgeCapability ?? providerOperationCapability(op);
    const requiredCapabilities = pinnedCapability
      ? PINNED_GITLAB_CI
      : this.snapshot.publication && op.type === "mergePullRequest"
        ? [PINNED_PUBLICATION_CAPABILITY, "pinned-merge-v1"]
        : this.snapshot.baseProvision
          ? REPOSITORY_BOUND_PROVISION_CAPABILITIES
          : this.snapshot.setupActor?.branchEdit
            ? ["settings-branch-proof-v1"]
            : undefined;
    for (let attempt = 0; ; attempt += 1) {
      if (options.signal?.aborted) throw unsentProviderDeadline("Repository operation cancelled");
      const maintenance = maintenanceRead();
      const automatic = maintenance?.kind === "upgrade" || !!maintenance?.automatic;
      const runtime = await selectRuntimeForProviderOp(this.db, {
        maintenanceRun: maintenance?.runId,
        ...this.snapshot,
        requiredCapability: this.snapshot.publication
          ? PINNED_PUBLICATION_CAPABILITY
          : (pinnedCapability ?? operationCapability),
        requiredCapabilities,
      });
      const authority = authorityForRuntime(runtime.id);
      if (
        !authority ||
        authority.connectionId !== runtime.activeConnectionId ||
        authority.activeConnectionSeq !== runtime.activeConnectionSeq
      )
        throw runtimeSessionSupersededError(runtime.name);
      const credential =
        (attempt === 0 ? initialCredential : undefined) ??
        (await this.resolveOperationCredential(op, attempt > 0));
      const endpoint = new URL(effectiveGitRepoUrl(this.snapshot.repoUrl));
      // Host-scoped operations carry a bare origin; repository operations
      // carry the full effective route.
      const repoUrl = endpoint.pathname === "/" ? endpoint.origin : endpoint.href;
      const sendAttempt = async (): Promise<T> => {
        const matchesProvider =
          this.snapshot.provider === "github"
            ? credential.authScheme === "github_token"
            : credential.authScheme === "gitlab_private_token" ||
              credential.authScheme === "gitlab_oauth";
        if (
          !matchesProvider ||
          (credential.envelope.bind.purpose === "git-token" &&
            !bindingMatches(credential.envelope.bind, gitTransportTokenBinding(repoUrl)))
        )
          throw new ProviderCredentialBindingError();
        await validateGitCredentialEnvelope(this.db, {
          ...this.snapshot,
          envelope: credential.envelope,
        });
        if (options.signal?.aborted) throw unsentProviderDeadline("Repository operation cancelled");
        const deadlineMs = Math.max(
          0,
          Math.min(
            deadlineAt - Date.now(),
            options.dispatchLease?.monotonicDeadlineAt === undefined
              ? Infinity
              : Math.ceil(options.dispatchLease.monotonicDeadlineAt - performance.now()),
          ),
        );
        if (deadlineMs <= 0) throw unsentProviderDeadline("Repository operation deadline elapsed");
        const publication = this.snapshot.publication;
        const command = {
          type: "ProviderOp" as const,
          ...(automatic ? { upgradeRead: true as const } : {}),
          ...(publication ? { pinnedPublication: true as const } : {}),
          provider: this.snapshot.provider,
          repoUrl,
          token: credential.envelope,
          authScheme: credential.authScheme,
          deadlineMs,
          op,
          ...(options.resultFeatures ? { resultFeatures: options.resultFeatures } : {}),
          ...(op.type === "branch_rules" &&
          op.expectedRepositoryId &&
          !op.branchPolicyEvidence &&
          this.snapshot.provider === "github" &&
          runtimeHasCapability(runtime.id, BRANCH_RULE_CREDENTIALS_CAPABILITY)
            ? { resultFeatures: ["branch_rule_credentials" as const] }
            : {}),
        } satisfies RuntimeCommandBody;
        const context = { db: this.db as AppDb, authority, command };
        const common = {
          runtime: { id: runtime.id },
          op,
          deadlineAt,
          nonWaiting,
          ...(maintenance ? { maintenance } : {}),
        } as const;
        const remote = this.snapshot.remote;
        const provision = this.snapshot.baseProvision;
        const replyAttempt =
          this.snapshot.reply && options.dispatchLease
            ? {
                lease: options.dispatchLease,
                callBudgetMs: deadlineMs,
                deletion: this.snapshot.replyDeletion,
              }
            : undefined;
        const permissionAttempt =
          op.type === "checkUserPushAccess" && options.dispatchLease
            ? { lease: options.dispatchLease, callBudgetMs: deadlineMs }
            : undefined;
        if (
          remote &&
          !publication &&
          (!!options.dispatchLease !== !!(provision ?? permissionAttempt ?? replyAttempt) ||
            (provision && this.snapshot.setupActor))
        )
          throw new CoverageChangedError();
        const fence =
          remote && publication
            ? pinnedPolicy.fence(context, {
                runtime: common.runtime,
                anchor: remote,
                call: publication,
                deadlineAt,
                digest: hashTaskStatePayload(command),
                lease: options.dispatchLease,
                expiresAt: credential.expiresAt?.getTime() ?? null,
                kid: credential.envelope.kid,
              })
            : remote && provision && options.dispatchLease
              ? remoteProvisionDispatchPolicy.fence(context, {
                  ...common,
                  ...provision,
                  anchor: remote,
                  kid: credential.envelope.kid,
                  expiresAt: credential.expiresAt?.getTime() ?? null,
                  lease: options.dispatchLease,
                  callBudgetMs: deadlineMs,
                })
              : remote
                ? remoteDispatchPolicy.fence(context, {
                    ...common,
                    anchor: remote,
                    ciRead: this.snapshot.ciRead,
                    restartRead: restarting() ? true : undefined,
                    ...(forgeCapability
                      ? { forgeCommandDigest: remoteCommandDigest(command) }
                      : {}),
                    setupActor: this.snapshot.setupActor,
                    historicalRead: options.historicalRead,
                    permissionAttempt,
                    replyAttempt,
                    kid: credential.envelope.kid,
                    expiresAt: credential.expiresAt?.getTime() ?? null,
                  })
                : providerDispatchPolicy.fence(context, {
                    ...common,
                    snapshot: this.snapshot,
                    coverageFence:
                      maintenance?.kind === "observer" && maintenance.provider === "git_pat"
                        ? {
                            integrationId: maintenance.integrationId,
                            lifecycleRevision: maintenance.lifecycleRevision,
                            accessRevision: maintenance.accessRevision,
                          }
                        : credential.coverageFence,
                    dispatchLease: options.dispatchLease,
                    readOnly: options.readOnly,
                    callBudgetMs: deadlineMs,
                  });
        // The bridge can return a relayed post-send error. Only the socket owner
        // can certify no-send once command dispatch is invoked.
        witness.sendStarted = true;
        const ack = await sendRuntimeCommand(
          runtime.id,
          command,
          deadlineMs + (automatic ? 35_000 : 5_000),
          authority,
          undefined,
          undefined,
          Object.assign(
            (dispatch: () => void) =>
              fence(() => {
                if (options.signal?.aborted)
                  throw unsentProviderDeadline("Repository operation cancelled");
                dispatch();
              }),
            { policy: fence.policy },
          ),
          forgeCapability ??
            (pinnedCapability && !operationCapability
              ? pinnedCapability
              : requiredCapabilities?.find((capability) => capability !== operationCapability)),
        ).catch(async (error: Error) => {
          if (op.type === "verifyGitPatRepository" && maintenance?.kind !== "upgrade") {
            if (error instanceof RuntimeRequiredError || error instanceof CommandNotDispatchedError)
              throw new RuntimeRequiredError();
            throw new GitProviderError("Git PAT verification did not complete", null, "transient");
          }
          if (error instanceof CommandPayloadTooLargeError)
            throw new GitProviderError(error.message, null, "invalid", { mutationUnsent: true });
          if (error instanceof CommandNotDispatchedError)
            throw new RuntimeRequiredError(undefined, { cause: error, mutationUnsent: true });
          if (error instanceof CommandAckLostError) {
            const read = credentialOp(op) === "provider_read";
            console.error("[git-provider] command acknowledgement lost:", error);
            throw new GitProviderError(
              "Repository operation outcome is unconfirmed",
              null,
              read ? "transient" : "ambiguous",
              { cause: error },
            );
          }
          // The socket owner wraps every post-send session or fence failure in
          // CommandAckLostError. Only a bare refusal coming from dispatch is
          // therefore proof of no physical socket write.
          if (error instanceof SessionSupersededError)
            throw runtimeSessionSupersededError(runtime.name, {
              cause: error,
              mutationUnsent: true,
            });
          if (error instanceof RuntimeRequiredError)
            throw new RuntimeRequiredError(error.message, { cause: error, mutationUnsent: true });
          // A typed provider error thrown by the command transport is a
          // socket-owner fence refusal. Received provider results are decoded
          // below, outside this catch; post-send failures are ACK loss.
          if (error instanceof GitProviderError)
            throw Object.assign(error, { mutationUnsent: true });
          if (error instanceof CommandAckRejectedError) {
            console.error("[git-provider] command rejected:", error);
            const secretUnavailable = error.ackError === "secret_unavailable";
            const redactionCapacity = error.errorCode === "redaction_capacity_exceeded";
            if (
              publication?.operationId &&
              op.type === "createPullRequest" &&
              (secretUnavailable || redactionCapacity)
            )
              await releasePossible(this.db as AppDb, publication.operationId);
            throw new GitProviderError(
              "Repository operation was rejected",
              null,
              redactionCapacity
                ? "redaction_capacity_exceeded"
                : secretUnavailable
                  ? "transient"
                  : credentialOp(op) === "provider_read"
                    ? "invalid"
                    : "ambiguous",
              // These two admission failures queue no ProviderOp. Other
              // rejected ACKs (including handler panics) are not such proof.
              { cause: error, mutationUnsent: secretUnavailable || redactionCapacity },
            );
          }
          throw error;
        });
        const result = schema.safeParse(ack.result);
        if (op.type === "verifyGitPatRepository" && (!result.success || !result.data.ok))
          throw new GitProviderError("Git PAT verification did not complete", null, "transient");
        if (!result.success)
          throw new GitProviderError("Runtime returned an invalid repository result");
        if (!result.data.ok) {
          const error = result.data.error;
          if (error.diagnostic !== undefined)
            console.warn("[git-provider] operation failed:", {
              operation: op.type,
              errorClass: error.class,
              diagnostic: error.diagnostic,
            });
          if (
            !(publication && op.type === "createPullRequest") &&
            attempt === 0 &&
            !automatic &&
            credential.expiresAt !== null &&
            (!this.snapshot.remote || credential.principal === "github_app") &&
            (!this.snapshot.baseProvision || op.type !== "pushBranch") &&
            (error.class === "unauthorized" ||
              (error.class === "merge_refused" && error.httpStatus === 401))
          )
            throw new ProviderCredentialRetryError();
          const failure = providerError(error, this.snapshot.provider, op);
          if (
            publication?.operationId &&
            op.type === "createPullRequest" &&
            (error.unsent ||
              (this.snapshot.provider === "github" &&
                error.class === "create_refused" &&
                error.httpStatus === 422) ||
              error.class === "rate_limited" ||
              error.class === "unauthorized" ||
              error.httpStatus === 403 ||
              error.httpStatus === 401)
          ) {
            await releasePossible(this.db as AppDb, publication.operationId);
          }
          // A lookup's missing resource cannot establish that the owned hook is gone.
          // Normalize before the send binder records the operation's disposition.
          if (
            this.snapshot.provider === "gitlab" &&
            op.type === "findWebhookRegistration" &&
            failure.errorClass === "not_found" &&
            failure.statusCode === 404
          )
            throw new GitProviderError(failure.message, failure.statusCode, "ambiguous", {
              cause: failure,
              wireDetail: failure.wireDetail,
              wireProvider: failure.wireProvider,
              mutationUnsent: failure.mutationUnsent,
            });
          throw failure;
        }
        this.snapshot.onCredentialUsed?.(op, credential);
        return result.data.value;
      };
      try {
        if (this.snapshot.publication) return await sendAttempt();
        return await runProviderSend(
          { operation: op.type, credential, fresh: attempt > 0 },
          sendAttempt,
        );
      } catch (error) {
        if (error instanceof ProviderCredentialRetryError) {
          // A definite credential refusal permits a fresh preparation attempt.
          witness.sendStarted = false;
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Webhook administration leases its own journal row (the claimed cleanup,
   * else the registration attempt) and commits that lease before dispatch, so
   * hard deletion waits for the call instead of racing it.
   */
  private async leaseWebhookAdministration(
    maxCallMs: number,
  ): Promise<ProviderDispatchLease | undefined> {
    const { hookCleanup, webhookFence, accountId } = this.snapshot;
    if (hookCleanup?.deletion) return undefined;
    const target: { owner: ProviderDispatchOwner; projectId: string | null } | null = hookCleanup
      ? {
          owner: { kind: "hook_cleanup", id: hookCleanup.id, claimToken: hookCleanup.claimToken },
          projectId: hookCleanup.projectId,
        }
      : webhookFence
        ? {
            owner: { kind: "webhook_registration", id: webhookFence.attemptId },
            projectId: webhookFence.projectId,
          }
        : null;
    if (!target) return undefined;
    const db = this.db;
    if ("rollback" in db)
      throw new Error("Provider dispatch requires its standalone database root");
    return db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, accountId);
      if (target.projectId) await lockNormalWorkProjects(tx, [target.projectId]);
      return beginProviderDispatchLease(tx, target.owner, maxCallMs);
    });
  }

  async admitRuntime(): Promise<void> {
    await selectRuntimeForProviderOp(this.db, this.snapshot);
  }
  checkUserPushAccess(input: { userId: string; login: string }) {
    return this.run(
      { type: "checkUserPushAccess", ...input, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.checkUserPushAccess,
    );
  }
  async requestReviewers(input: { number: number; userId: string; login: string }): Promise<void> {
    await this.run(
      { type: "request_reviewers", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.request_reviewers,
    );
  }
  branchRules(branch: string) {
    return this.run(
      { type: "branch_rules", branch, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.branch_rules,
    );
  }
  /**
   * The signing policy a GitHub branch would get, from rulesets and the
   * classic protection inventory, read with the same credential operation:
   * `null` when undecided or not a GitHub App or account-token remote, in
   * which case nothing is sent. Sent only to a runtime advertising the
   * evidence capability, read-only, under `BRANCH_POLICY_EVIDENCE_BUDGET_MS`.
   */
  async branchPolicyEvidence(branch: string): Promise<{ requiresSignedCommits: boolean } | null> {
    const kind = this.snapshot.remote?.kind;
    const authority =
      this.snapshot.provider !== "github"
        ? null
        : kind === "github_app"
          ? ("installation" as const)
          : kind === "pat"
            ? ("account" as const)
            : null;
    if (authority === null) return null;
    const reply = await this.run(
      {
        type: "branch_rules",
        branch,
        branchPolicyEvidence: authority,
        ...this.frozenPermissionIdentity(),
      },
      providerOpResultSchemas.branch_rules,
      { readOnly: true },
      BRANCH_POLICY_EVIDENCE_BUDGET_MS,
    );
    return reply.branchPolicy ?? null;
  }
  async probe() {
    const reply = await this.probeRepositoryIdentity();
    if ("denied" in reply)
      throw new GitProviderError(
        "Repository probe could not verify the repository",
        reply.denied === "transient" ? 503 : null,
        reply.denied,
      );
    return reply;
  }
  verifySavedApp(expectedRepositoryId: string) {
    return this.run({ type: "probe", expectedRepositoryId }, providerOpResultSchemas.probe, {
      readOnly: true,
    });
  }
  /** Setup callers inspect denied replies without losing the attested repository. */
  probeRepositoryIdentity() {
    return this.run(
      {
        type: "probe",
        ...(this.snapshot.remote?.kind === "github_app"
          ? { expectedRepositoryId: this.expectedRepositoryId() }
          : {}),
      },
      providerOpResultSchemas.probe,
    );
  }
  async verifyGitPatRepository(
    expectedRepositoryId?: string,
    strict = false,
    savedBot?: NonNullable<RemoteAnchor["grant"]>,
  ) {
    if (
      !this.snapshot.repoUrl.startsWith("https://") ||
      (!this.snapshot.verificationEnvelope && !this.snapshot.remote)
    )
      throw new GitProviderError(
        "Git PAT verification requires an HTTPS repository and sealed token",
        null,
        "invalid",
      );
    if (
      expectedRepositoryId !== undefined &&
      !forgeWireIdSchema.safeParse(expectedRepositoryId).success
    )
      throw new GitProviderError("Invalid expected repository ID", null, "invalid");
    return this.run(
      {
        type: "verifyGitPatRepository",
        ...(strict ? { cutoverExpiry: true as const } : {}),
        ...(savedBot
          ? { bot: { kind: savedBot.kind, path: savedBot.path, userId: savedBot.userId } }
          : this.snapshot.remote?.grant
            ? {
                bot: {
                  kind: this.snapshot.remote.grant.kind,
                  path: this.snapshot.remote.grant.path,
                  userId: this.snapshot.remote.grant.userId,
                },
              }
            : {}),
        ...(expectedRepositoryId !== undefined ? { expectedRepositoryId } : {}),
      },
      providerOpResultSchemas.verifyGitPatRepository,
      { readOnly: true },
    );
  }
  validateCredentials(defaultBranch: string) {
    return this.run(
      { type: "validateCredentials", defaultBranch },
      providerOpResultSchemas.validateCredentials,
    );
  }
  checkBranch(branch: string) {
    return this.run(
      { type: "checkBranch", branch, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.checkBranch,
    );
  }
  pushBranch(input: Types.PushBranchInput) {
    return this.run(
      {
        type: "pushBranch",
        ...input,
        ...(this.snapshot.baseProvision
          ? { expectedRepositoryId: this.expectedRepositoryId() }
          : {}),
      },
      providerOpResultSchemas.pushBranch,
    );
  }
  recoverBranch(headBranch: string) {
    return this.run(
      {
        type: "listForgeItems",
        expectedRepositoryId: this.expectedRepositoryId(),
        targetKind: "pr",
        state: "all",
        recoveryBranch: headBranch,
      },
      providerOpResultSchemas.listForgeItems,
    );
  }

  createPullRequest(
    input: Types.CreatePullRequestInput,
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      {
        type: "createPullRequest",
        ...input,
        expectedRepositoryId: this.expectedRepositoryId(),
        ...(this.snapshot.publication && "headSha" in this.snapshot.publication.owner
          ? { expectedHeadSha: this.snapshot.publication.owner.headSha }
          : {}),
      },
      providerOpResultSchemas.createPullRequest,
      options,
    );
  }
  findPullRequests(input: Types.FindPullRequestsInput) {
    return this.run(
      {
        type: "findPullRequests",
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        expectedRepositoryId: this.expectedRepositoryId(),
      },
      providerOpResultSchemas.findPullRequests,
      input,
    );
  }
  getPullRequestStatus(ref: Types.PullRequestRef & Types.ForgeOperationOptions) {
    return this.run(
      {
        type: "getPullRequest",
        number: ref.number,
        expectedRepositoryId: this.expectedRepositoryId(),
      },
      providerOpResultSchemas.getPullRequest,
      ref,
    );
  }
  mergePullRequest(input: Types.MergePullRequestInput & Types.ForgeOperationOptions) {
    return this.run(
      {
        type: "mergePullRequest",
        ...(this.snapshot.publication ? { expectedRepositoryId: this.expectedRepositoryId() } : {}),
        number: input.number,
        expectedHeadSha: input.expectedHeadSha,
        expectedBaseBranch: input.expectedBaseBranch,
        traceId: input.traceId,
      },
      providerOpResultSchemas.mergePullRequest,
      input,
      90_000,
    );
  }
  async updatePullRequest(ref: Types.PullRequestRef, patch: Types.UpdatePullRequestPatch) {
    await this.run(
      {
        type: "updatePullRequest",
        number: ref.number,
        ...patch,
        expectedRepositoryId: this.expectedRepositoryId(),
      },
      providerOpResultSchemas.updatePullRequest,
      ref,
    );
  }
  createWebhook(input: Types.CreateWebhookInput, options: Types.ForgeWebhookOptions = {}) {
    return this.run(
      { type: "registerWebhook", ...input },
      providerOpResultSchemas.registerWebhook,
      options,
    );
  }
  findWebhookRegistration(input: { registrationId: string; webhookUrl: string }) {
    return this.run(
      { type: "findWebhookRegistration", ...input },
      providerOpResultSchemas.findWebhookRegistration,
    );
  }
  async updateWebhookEvents(
    input: Types.UpdateWebhookEventsInput,
    options: Types.ForgeWebhookOptions = {},
  ) {
    await this.run(
      { type: "updateWebhookEvents", ...input },
      providerOpResultSchemas.updateWebhookEvents,
      options,
    );
  }
  async deleteWebhook(webhookId: string, options: Types.ForgeWebhookOptions = {}) {
    const result = await this.run(
      { type: "deleteWebhook", webhookId },
      providerOpResultSchemas.deleteWebhook,
      options,
    );
    return { notFound: result?.notFound ?? false };
  }
  private expectedRepositoryId(): string {
    const parsed = forgeWireIdSchema.safeParse(
      this.snapshot.frozenForgeAuthority?.repository.id ?? this.snapshot.forgeRepoId,
    );
    if (!parsed.success)
      throw new GitProviderError("Frozen repository identity required", null, "invalid");
    return parsed.data;
  }

  resolveUser(login: string) {
    return this.run({ type: "resolveUser", login }, providerOpResultSchemas.resolveUser);
  }

  getPostingIdentity(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["getPostingIdentity"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "getPostingIdentity", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.getPostingIdentity,
      options,
    );
  }
  listForgeItems(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["listForgeItems"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "listForgeItems", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.listForgeItems,
      options,
    );
  }
  readForgeItem(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["readForgeItem"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "readForgeItem", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.readForgeItem,
      options,
    );
  }
  readConversation(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["readConversation"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "readConversation", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.readConversation,
      options,
    );
  }
  getCommentTarget(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["getCommentTarget"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "getCommentTarget", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.getCommentTarget,
      options,
    );
  }
  postComment(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["postComment"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "postComment", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.postComment,
      options,
    );
  }
  updateComment(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["updateComment"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "updateComment", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.updateComment,
      options,
    );
  }
  deleteComment(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["deleteComment"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "deleteComment", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.deleteComment,
      options,
    );
  }
  addReaction(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["addReaction"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "addReaction", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.addReaction,
      options,
    );
  }
  removeReaction(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["removeReaction"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "removeReaction", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.removeReaction,
      options,
    );
  }
  findCommentByMarker(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["findCommentByMarker"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "findCommentByMarker", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.findCommentByMarker,
      options,
    );
  }
  getPullRequestTarget(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["getPullRequestTarget"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "getPullRequestTarget", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.getPullRequestTarget,
      options,
    );
  }
  listOpenPullRequestsByHead(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["listOpenPullRequestsByHead"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      {
        type: "listOpenPullRequestsByHead",
        ...input,
        expectedRepositoryId: this.expectedRepositoryId(),
      },
      providerOpResultSchemas.listOpenPullRequestsByHead,
      options,
    );
  }
  resolveTagCommit(
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations["resolveTagCommit"]["input"],
    options: Types.ForgeOperationOptions = {},
  ) {
    return this.run(
      { type: "resolveTagCommit", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.resolveTagCommit,
      options,
    );
  }
  private frozenPermissionIdentity() {
    const held = maintenanceRead();
    return (held?.kind === "signing" && held.automatic) ||
      this.snapshot.frozenForgeAuthority ||
      this.snapshot.remote
      ? { expectedRepositoryId: this.expectedRepositoryId() }
      : {};
  }

  getCollaboratorPermission(input: Types.GetCollaboratorPermissionInput) {
    return this.run(
      { type: "getCollaboratorPermission", ...input, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.getCollaboratorPermission,
    );
  }
  getMemberAccessLevel(input: Types.GetMemberAccessLevelInput) {
    return this.run(
      { type: "getMemberAccessLevel", ...input, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.getMemberAccessLevel,
    );
  }
  readCommitChecks(input: {
    sha: string;
    pullRequestNumber?: number;
    expectedPullRequestId?: string;
    retainedPipelineIds?: string[];
  }) {
    return this.run(
      {
        type: "readCommitChecks",
        expectedRepositoryId: this.expectedRepositoryId(),
        ...input,
        ...(this.snapshot.ciRead && this.snapshot.provider === "gitlab"
          ? {
              verifyEmptyCommit: true as const,
              separatePipelines: true as const,
              proveTagExclusions: true as const,
            }
          : {}),
      },
      providerOpResultSchemas.readCommitChecks,
      { resultFeatures: ["missing_commit"] },
      90_000,
    );
  }
  async getPullRequestChecks(ref: Types.PullRequestRef): Promise<Types.PullRequestChecks> {
    const target = await this.getPullRequestTarget({ number: ref.number });
    const checks = await this.readCommitChecks({
      sha: target.headSha,
      pullRequestNumber: ref.number,
    });
    return {
      state: target.state,
      headSha: target.headSha,
      settlements: checks.status === "ok" ? checks.settlements : [],
    };
  }
  getCheckRunDetails(id: string) {
    return this.run(
      { type: "readFailedJobDetails", id, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.readFailedJobDetails,
      { resultFeatures: ["component_detail"] },
      90_000,
    );
  }
  /** A failed job's provider artifacts: its workflow run's on GitHub, its archive on GitLab. */
  listCiJobArtifacts(id: string): Promise<Types.CiJobArtifacts> {
    return this.run(
      { type: "listCiJobArtifacts", id, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.listCiJobArtifacts,
      {},
      90_000,
    );
  }
  /** Redacted repack of one scope's artifacts, streamed by the runtime to `uploadUrl`. */
  uploadCiArtifacts(input: Types.UploadCiArtifactsInput): Promise<Types.CiArtifactsUpload> {
    return this.run(
      { type: "uploadCiArtifacts", ...input, expectedRepositoryId: this.expectedRepositoryId() },
      providerOpResultSchemas.uploadCiArtifacts,
      {},
      ciArtifactsUploadBudgetMs(input.maxBytes),
    );
  }
  listFiles(input: Types.ListFilesInput) {
    return this.run(
      { type: "listRepoFiles", ...input, ...this.frozenPermissionIdentity() },
      providerOpResultSchemas.listRepoFiles,
    );
  }
  listOpenMergeRequests(input: { targetBranch: string }) {
    return this.run(
      { type: "listOpenMergeRequests", ...input },
      providerOpResultSchemas.listOpenMergeRequests,
    );
  }
  gitlabBotIdentity() {
    return this.run({ type: "gitlabBotIdentity" }, providerOpResultSchemas.gitlabBotIdentity);
  }
  async gitlabBotCoverage(userId: string) {
    const reply = await this.gitlabBotCoverageResult(userId);
    if ("denied" in reply)
      throw new GitProviderError(
        "Incomplete bot coverage evidence",
        reply.denied === "transient" ? 503 : null,
        reply.denied,
      );
    return reply;
  }
  /** A denied inventory can attest direct projects but cannot grant coverage. */
  async gitlabBotCoverageResult(userId: string, strict = false) {
    const reply = await this.run(
      {
        type: "gitlabBotCoverage",
        userId,
        includeEvidence: true,
        ...(strict ? { cutoverPagination: true as const } : {}),
      },
      providerOpResultSchemas.gitlabBotCoverage,
      {},
      110_000,
    );
    if ("denied" in reply) return reply;
    if (
      !reply.writeEvidence ||
      reply.memberships.some(
        (m) => m.membershipExpiresAt === undefined || (m.kind === "project" && !m.projectId),
      )
    ) {
      if (reply.repositoryObservations?.length)
        return {
          denied: "unverified" as const,
          repositoryObservations: reply.repositoryObservations,
        };
      throw new GitProviderError("Incomplete bot coverage evidence", null, "invalid");
    }
    return reply;
  }
  gitlabBotProjects(input: {
    coverage: { kind: "group" | "project"; path: string }[];
    cursor?: GitlabProjectsCursor | null;
    pageSize?: number | null;
  }) {
    return this.run(
      { type: "gitlabBotProjects", ...input },
      providerOpResultSchemas.gitlabBotProjects,
      {},
      60_000,
    );
  }
  gitlabProjectLookup(path: string) {
    return this.run(
      { type: "gitlabProjectLookup", path },
      providerOpResultSchemas.gitlabProjectLookup,
    );
  }
}

/**
 * Host-scoped GitLab provider: repoUrl is the bare `https://<host>` origin and
 * only host operations are sent. A stored bot credential carries its
 * integration fence; a probe credential has none.
 */
export function createGitlabHostProvider(
  db: AppDbOrTx,
  input: { accountId: string; host: string; credential: ResolvedGitCredential },
): RuntimeGitProvider {
  if (input.credential.authScheme !== "gitlab_private_token")
    throw new GitProviderError("GitLab bot credentials use a private token", null, "invalid");
  return new RuntimeGitProvider(db, {
    accountId: input.accountId,
    provider: "gitlab",
    repoUrl: `https://${input.host}`,

    resolve: () => Promise.resolve(input.credential),
  });
}

/** Origin-bound installation identity lookup, admitted only by supporting runtime sockets. */
export function createForgeUserLookupProvider(
  db: AppDbOrTx,
  input: {
    accountId: string;
    provider: "github" | "gitlab";
    host: string;
    credential: ResolvedGitCredential;
  },
): Pick<RuntimeGitProvider, "resolveUser"> {
  return new RuntimeGitProvider(db, {
    accountId: input.accountId,
    provider: input.provider,
    repoUrl: `https://${input.host}`,

    resolve: () => Promise.resolve(input.credential),
  });
}

interface SnapshotProviderInput {
  webhookFence?: WebhookRegistrationFence;
  hookCleanup?: HookCleanupLeaseOwner;
  accountId: string;
  provider: "github" | "gitlab";
  repoUrl: string;
  /** A PAT to use. Without one the snapshot target's selected coverage candidate is used. */
  envelope?: SealedEnvelope;
  /** Coverage target only; the provider does not fence on this project row. */
  projectId?: string | null;
  forgeRepoId?: string | null;
  taskId?: string;
  actor: GitActor;
  setupActor?: SetupActor;
  credential?: ResolvedGitCredential;
}

export async function createGitProviderForSnapshot(
  db: AppDbOrTx,
  snapshot: SnapshotProviderInput,
): Promise<RuntimeGitProvider> {
  if (snapshot.envelope)
    await validateGitCredentialEnvelope(db, { ...snapshot, envelope: snapshot.envelope });
  if (snapshot.provider === "github") parseGitHubRepoUrl(snapshot.repoUrl);
  else parseGitLabRepoUrl(snapshot.repoUrl);
  return new RuntimeGitProvider(db, {
    accountId: snapshot.accountId,
    provider: snapshot.provider,
    repoUrl: snapshot.repoUrl,
    forgeRepoId: snapshot.forgeRepoId,
    taskId: snapshot.taskId,
    webhookFence: snapshot.webhookFence,
    hookCleanup: snapshot.hookCleanup,
    verificationEnvelope: snapshot.envelope,
    setupActor: snapshot.setupActor,
    resolve: (op, operation, fresh, targetKind) => {
      if (
        snapshot.provider === "github" &&
        op === "webhook_admin" &&
        snapshot.credential &&
        snapshot.credential.principal !== "pat"
      )
        throw new WebhookAdminUnavailableError();
      if (snapshot.credential && (!fresh || snapshot.credential.principal === "pat"))
        return Promise.resolve(snapshot.credential);
      return resolveGitCredentialForSnapshot(db, {
        ...snapshot,
        selectedIntegrationId: snapshot.credential?.coverageFence?.integrationId,
        op,
        operation,
        fresh,
        targetKind,
        actor: snapshot.actor ?? null,
      });
    },
  });
}

export async function createGitProviderForProject(
  db: AppDbOrTx,
  opts: {
    projectId: string;
    taskId?: string;
    actor: GitActor;
    /** Internal hook restore operations can select the stored PAT explicitly. */
    credential?: "pat" | ResolvedGitCredential;
    onCredentialUsed?: ProviderSnapshot["onCredentialUsed"];
    expectedRepository?: SourceRepositoryIdentity;
    frozenForgeAuthority?: ForgeFrozenAuthority;
    webhookFence?: WebhookRegistrationFence;
    hookCleanup?: HookCleanupLeaseOwner;
    dispatchLease?: ProviderDispatchLease;
    readOnly?: boolean;
  },
): Promise<RuntimeGitProvider> {
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, opts.projectId))
    .limit(1);
  if (!project) throw new GitProviderError("Project not found", 404);
  if (
    opts.expectedRepository &&
    (!project.repoUrl ||
      project.gitProvider !== opts.expectedRepository.provider ||
      !sameRepositoryUrl(
        project.repoUrl,
        opts.expectedRepository.repoUrl,
        opts.expectedRepository.provider,
      ))
  )
    throw new ProjectRepositoryMismatchError();
  const forgeRepoId = await ensureProjectRepositoryId(
    db,
    project,
    opts.frozenForgeAuthority,
    opts.expectedRepository?.forgeRepoId ?? opts.frozenForgeAuthority?.repository.id,
  );
  if (
    opts.expectedRepository &&
    !isSameProjectRepository(
      {
        repoUrl: opts.expectedRepository.repoUrl,
        gitProvider: opts.expectedRepository.provider,
        forgeRepoId: opts.expectedRepository.forgeRepoId,
      },
      { ...project, forgeRepoId },
    )
  )
    throw new ProjectRepositoryMismatchError();
  let readyProject = project;
  if (project.forgeRepoId !== forgeRepoId) {
    const [current] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, project.id));
    if (
      !current ||
      current.accountId !== project.accountId ||
      current.repoUrl !== project.repoUrl ||
      current.gitProvider !== project.gitProvider ||
      current.forgeRepoId !== forgeRepoId
    )
      throw new ProjectRepositoryMismatchError();
    readyProject = current;
  }
  const repo = await requireReadyRepo(db, readyProject);
  if (repo.gitProvider === "github") parseGitHubRepoUrl(repo.repoUrl);
  else parseGitLabRepoUrl(repo.repoUrl);
  if (opts.frozenForgeAuthority)
    return createForgeRuntimeProvider(db, opts.frozenForgeAuthority, {
      projectId: project.id,
      taskId: opts.taskId,
      dispatchLease: opts.dispatchLease,
    });
  return new RuntimeGitProvider(
    db,
    {
      accountId: project.accountId,
      provider: repo.gitProvider,
      repoUrl: repo.repoUrl,
      projectId: project.id,
      forgeRepoId,
      taskId: opts.taskId,
      onCredentialUsed: opts.onCredentialUsed,
      webhookFence: opts.webhookFence,
      hookCleanup: opts.hookCleanup,
      resolve: async (op, operation, fresh, targetKind) => {
        if (opts.credential === "pat") {
          if (op !== "webhook_admin")
            throw new GitProviderError("Forced PAT credentials require webhook administration");
          const credential = await readProjectPat(db, project.id);
          if (!credential) throw new WebhookAdminUnavailableError();
          return credential;
        }
        if (opts.credential) {
          if (
            repo.gitProvider === "github" &&
            op === "webhook_admin" &&
            opts.credential.principal !== "pat"
          )
            throw new WebhookAdminUnavailableError();
          return opts.credential;
        }
        return resolveGitCredential(db, {
          projectId: project.id,
          op,
          operation,
          fresh,
          targetKind,
          actor: opts.actor ?? null,
        });
      },
    },
    { dispatchLease: opts.dispatchLease, readOnly: opts.readOnly },
  );
}

/** Project-backed clients prepare immutable identity before constructing a frozen snapshot. */
export async function prepareForgeRuntimeProvider(
  db: AppDbOrTx,
  frozen: ForgeFrozenAuthority,
  options: Types.ForgeOperationOptions & {
    projectId?: string;
    taskId?: string;
    dispatchLease?: ProviderDispatchLease;
  } = {},
): Promise<RuntimeGitProvider> {
  if (options.projectId) {
    const [project] = await db
      .select(connectionProjectSelection())
      .from(projects)
      .where(eq(projects.id, options.projectId));
    if (!project) throw new ProjectRepositoryMismatchError();
    await ensureProjectRepositoryId(db, project, frozen);
  }
  return createForgeRuntimeProvider(db, frozen, options);
}

/**
 * Download, repack and upload at a 5 MiB/s floor, capped so the settlement
 * lease renewed before the call outlives it.
 */
export function ciArtifactsUploadBudgetMs(maxBytes: number): number {
  return Math.min(240_000, 30_000 + Math.ceil((2 * maxBytes) / (5 * 1024 * 1024)) * 1000);
}

/** Every dispatch retains the admitted connection and secret, including token renewal. */
export function createForgeRuntimeProvider(
  db: AppDbOrTx,
  frozen: ForgeFrozenAuthority,
  options: Types.ForgeOperationOptions & {
    projectId?: string;
    taskId?: string;
    dispatchLease?: ProviderDispatchLease;
  } = {},
): RuntimeGitProvider {
  if (!forgeWireIdSchema.safeParse(frozen.repository.id).success)
    throw new GitProviderError("Frozen repository identity required", null, "invalid");
  return new RuntimeGitProvider(
    db,
    {
      frozenForgeAuthority: frozen,
      accountId: frozen.accountId,
      provider: frozen.provider,
      repoUrl: frozen.repository.url,
      projectId: options.projectId,
      taskId: options.taskId,
      forgeRepoId: frozen.repository.id,
      resolve: async (op, operation, fresh, targetKind) => {
        if (!(await revalidateForgeConnection(db, frozen, options.projectId, false)))
          throw new FrozenForgeAuthorityStaleError();
        const config = frozen.config;
        const credential =
          config.via === "pat"
            ? await readProjectPat(db, config.projectId)
            : await resolveGitCredentialForSnapshot(db, {
                accountId: frozen.accountId,
                provider: frozen.provider,
                repoUrl: frozen.repository.url,
                forgeRepoId: frozen.repository.id,
                projectId: options.projectId,
                selectedIntegrationId: config.integrationId,
                actor: null,
                op,
                operation,
                fresh,
                targetKind,
              });
        const authority = credential?.authority;
        if (
          !credential ||
          !authority ||
          (config.via === "pat"
            ? authority.kind !== "pat"
            : authority.kind === "pat" || authority.integrationId !== config.integrationId) ||
          (frozen.secretId !== null &&
            (!("secretId" in authority) ||
              authority.secretId !== frozen.secretId ||
              authority.secretUpdatedAt !== frozen.secretUpdatedAt)) ||
          (config.via === "installation" &&
            (credential.coverageFence?.lifecycleRevision !== frozen.lifecycleRevision ||
              credential.coverageFence.accessRevision !== frozen.accessRevision))
        )
          throw new FrozenForgeAuthorityStaleError();
        return credential;
      },
    },
    options,
  );
}

registerRuntimePolicyError("GitProviderError", GitProviderError.prototype);
registerRuntimePolicyError(
  "FrozenForgeAuthorityStaleError",
  FrozenForgeAuthorityStaleError.prototype,
);
registerRuntimePolicyError("RuntimeRequiredError", RuntimeRequiredError.prototype);
registerRuntimePolicyError("CoverageChangedError", CoverageChangedError.prototype);
registerRuntimePolicyError(
  "WebhookRegistrationChangedError",
  WebhookRegistrationChangedError.prototype,
);
registerRuntimePolicyError("ProviderDispatchLeaseExpired", ProviderDispatchLeaseExpired.prototype);
registerRuntimePolicyError("AccountDeletionStartedError", AccountDeletionStartedError.prototype);
registerRuntimePolicyError("ProjectDeletionStartedError", ProjectDeletionStartedError.prototype);
/**
 * A deletion-owned hook teardown sends only while its project's hard deletion
 * is underway and the teardown still holds the cleanup claim. Project before
 * cleanup row, the order every cleanup claim takes.
 */
async function assertDeletionHookTeardown(
  tx: Tx,
  owner: HookCleanupLeaseOwner,
  projectId: string,
): Promise<void> {
  const [project] = await tx
    .select({
      projectDeletion: projects.canvasDeletionStartedAt,
      accountDeletion: accounts.deletionStartedAt,
    })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(projects.id, projectId))
    .for("share", { of: projects });
  if (!project || (project.projectDeletion === null && project.accountDeletion === null))
    throw new GitProviderError("Hook teardown requires the project's deletion", null, "forbidden");
  const [claim] = await tx
    .select({ id: projectHookCleanups.id })
    .from(projectHookCleanups)
    .where(
      and(
        eq(projectHookCleanups.id, owner.id),
        isNull(projectHookCleanups.remoteId),
        eq(projectHookCleanups.projectId, projectId),
        eq(projectHookCleanups.claimToken, owner.claimToken),
        sql`${projectHookCleanups.claimUntil} > clock_timestamp()`,
      ),
    )
    .for("share");
  if (!claim) throw new GitProviderError("Hook cleanup owner changed", null, "forbidden");
}

const providerDispatchPolicy = defineDispatchPolicy(
  "git-provider",
  z.object({
    maintenance: maintenanceReadSchema.optional(),
    runtime: z.object({
      id: z.string(),
    }),
    snapshot: z.object({
      probeOwner: dispatchPolicySchema.optional(),
      setupActor: setupActorSchema.optional(),
      frozenForgeAuthority: forgeFrozenAuthoritySchema.optional(),
      accountId: z.string(),
      provider: z.enum(["github", "gitlab"]),
      repoUrl: z.string(),
      projectId: z.string().optional(),
      forgeRepoId: z.string().nullable().optional(),
      webhookFence: z
        .object({
          projectId: z.string(),
          attemptId: z.string(),
          expectedWebhookId: z.string().nullable(),
          cleanup: z.boolean().optional(),
          eventsVersion: z.number().int().optional(),
        })
        .optional(),
      hookCleanup: z
        .object({
          id: z.string(),
          claimToken: z.string(),
          projectId: z.string().nullable(),
          deletion: z.boolean().optional(),
        })
        .optional(),
    }),
    coverageFence: z
      .object({
        integrationId: z.string(),
        lifecycleRevision: z.number().int(),
        accessRevision: z.number().int(),
      })
      .nullish(),
    op: providerOperationSchema,
    deadlineAt: z.number(),
    dispatchLease: providerDispatchLeaseSchema.optional(),
    readOnly: z.boolean().optional(),
    callBudgetMs: z.number().int().nonnegative(),
    nonWaiting: z.literal(true).optional(),
  }),
  async (
    { db, authority, command },
    {
      runtime,
      maintenance,
      snapshot,
      coverageFence,
      op,
      deadlineAt,
      dispatchLease,
      readOnly,
      callBudgetMs,
      nonWaiting,
    },
    dispatch,
  ) => {
    if (!dispatch) return;
    if (readOnly && credentialOp(op) !== "provider_read")
      throw new GitProviderError("Read-only provider attempt cannot mutate", null, "forbidden");

    return withUnsentDispatchContentionRetry(
      "provider dispatch fence",
      (send) =>
        withLockSite("provider dispatch fence", () =>
          db.transaction(async (tx) => {
            let automaticUntil: number | undefined;
            if (maintenance?.kind === "upgrade") {
              const { assertUpgradeDispatch } = await import("./upgrade-source");
              automaticUntil = await assertUpgradeDispatch(tx, maintenance, command);
            }
            if (maintenance && maintenance.kind !== "upgrade" && maintenance.automatic) {
              const { assertClearanceDispatch } = await import("./upgrade-clearance");
              try {
                automaticUntil = await assertClearanceDispatch(tx, maintenance, command);
              } catch (error) {
                // Preserve certified pre-send refusal across the relay.
                const { BackfillBlock } = await import("./backfill-evidence");
                if (error instanceof BackfillBlock)
                  throw new CommandNotDispatchedError("Automatic Git read no longer authorized");
                throw error;
              }
            }
            await prepareProviderDispatchAccount(tx, snapshot.accountId);
            if (snapshot.setupActor)
              await lockSetupDispatch(tx, snapshot.accountId, snapshot.setupActor);
            await authority.assertHeld(tx);
            // Only installation/grant authority precedes runtime ownership. Frozen
            // project and credential locks belong after runtime admission.
            const finishForgeFence = snapshot.frozenForgeAuthority
              ? await prepareForgeConnectionFence(
                  tx,
                  snapshot.frozenForgeAuthority,
                  snapshot.projectId,
                  { nonWaiting: true },
                )
              : undefined;
            await assertCoverageFence(tx, coverageFence);
            await assertProviderRuntime(tx, runtime, snapshot.accountId, maintenance?.runId);
            if (snapshot.probeOwner) {
              if (op.type !== "probe" || snapshot.probeOwner.kind !== "repo-fetch-owner")
                throw new CommandNotDispatchedError("Invalid repository probe owner");
              await executeDispatchOwnerPolicy(tx, snapshot.probeOwner);
            }
            // A cleanup's frozen target may be a repository the project left; its
            // persisted owner still names the project whose deletion refuses the send.
            // Project before journal owner, as every cleanup claim and registration locks them.
            const cleanupProjectId = async () => {
              if (!snapshot.hookCleanup) return undefined;
              const [cleanup] = await tx
                .select({ projectId: projectHookCleanups.projectId })
                .from(projectHookCleanups)
                .where(
                  and(
                    eq(projectHookCleanups.id, snapshot.hookCleanup.id),
                    isNull(projectHookCleanups.remoteId),
                  ),
                );
              if (!cleanup)
                throw new GitProviderError("Hook cleanup owner changed", null, "forbidden");
              return cleanup.projectId ?? undefined;
            };
            const deletionProjectId = snapshot.projectId ?? (await cleanupProjectId());
            if (
              finishForgeFence &&
              !(await finishForgeFence(
                [snapshot.projectId, deletionProjectId].filter(
                  (id): id is string => id !== undefined,
                ),
              ))
            )
              throw new FrozenForgeAuthorityStaleError();
            if (snapshot.projectId) {
              const projectPredicate = eq(projects.id, snapshot.projectId);
              const [project] = await acquireRowLocks(tx, {
                site: "provider dispatch project",
                ids: [snapshot.projectId],
                lock: (db) =>
                  db
                    .select(projectRepoSelection())
                    .from(projects)
                    .where(projectPredicate)
                    .for("share", { skipLocked: true })
                    .limit(1),
                idOf: (row) => row.id,
                existing: async (_, db) =>
                  (await db.select({ id: projects.id }).from(projects).where(projectPredicate)).map(
                    (row) => row.id,
                  ),
              });
              const forgeRepoId = project ? await resolveProjectRepositoryId(tx, project) : null;
              if (
                !project ||
                project.accountId !== snapshot.accountId ||
                !project.repoUrl ||
                !sameRepositoryUrl(project.repoUrl, snapshot.repoUrl, snapshot.provider) ||
                project.gitProvider !== snapshot.provider ||
                (snapshot.forgeRepoId != null && forgeRepoId !== snapshot.forgeRepoId)
              )
                throw new ProjectRepositoryMismatchError();
            }
            const deletionTeardown = snapshot.hookCleanup?.deletion === true;
            if (deletionTeardown) {
              if (deletionProjectId === undefined || !snapshot.hookCleanup)
                throw new GitProviderError("Hook cleanup owner changed", null, "forbidden");
              await assertDeletionHookTeardown(tx, snapshot.hookCleanup, deletionProjectId);
            } else if (snapshot.hookCleanup && deletionProjectId !== undefined)
              await lockNormalWorkProjects(tx, [deletionProjectId]);
            const lease = dispatchLease
              ? await assertProviderDispatchLease(tx, dispatchLease, snapshot)
              : null;
            if (
              snapshot.hookCleanup &&
              !snapshot.projectId &&
              (await cleanupProjectId()) !== deletionProjectId
            )
              throw new GitProviderError("Hook cleanup owner changed", null, "forbidden");
            if (lease && lease.remainingMs + PROVIDER_DISPATCH_MARGIN_MS < callBudgetMs)
              throw new ProviderDispatchLeaseExpired();
            let originalMerge = false;
            if (lease?.original && dispatchLease?.owner.kind === "member_merge") {
              const [command] = await tx
                .select({
                  number: resultMemberMergeCommands.prNumber,
                  head: resultMemberMergeCommands.submittedHeadSha,
                })
                .from(resultMemberMergeCommands)
                .where(eq(resultMemberMergeCommands.id, dispatchLease.owner.id));
              originalMerge =
                command !== undefined &&
                ((op.type === "getPullRequest" && op.number === command.number) ||
                  (op.type === "mergePullRequest" &&
                    op.number === command.number &&
                    op.expectedHeadSha.toLowerCase() === command.head.toLowerCase()));
              if (!originalMerge)
                throw new GitProviderError("Provider journal target changed", null, "forbidden");
            }
            let originalOutboxRead = false;
            if (lease?.original && dispatchLease?.owner.kind === "outbox") {
              const [journal] = await tx
                .select()
                .from(integrationOutbox)
                .where(eq(integrationOutbox.id, dispatchLease.owner.id));
              const checkpoint = forgeCheckpointSchema.safeParse(journal?.providerCheckpoint);
              originalOutboxRead =
                journal !== undefined &&
                checkpoint.success &&
                checkpoint.data.opId === journal.id &&
                checkpoint.data.resendCount === journal.resendCount &&
                isDeepStrictEqual(
                  checkpoint.data.coordinates.authority,
                  snapshot.frozenForgeAuthority,
                ) &&
                op.type === "findCommentByMarker" &&
                op.target.kind === checkpoint.data.coordinates.targetKind &&
                op.target.number === checkpoint.data.coordinates.number &&
                op.marker === checkpoint.data.marker &&
                op.authorId === checkpoint.data.authorId;
              if (!originalOutboxRead)
                throw new GitProviderError("Provider journal target changed", null, "forbidden");
            }
            if (!originalMerge && !originalOutboxRead && !deletionTeardown)
              await assertNormalProviderDispatch(tx, snapshot.accountId, deletionProjectId);
            if (snapshot.webhookFence)
              await assertWebhookRegistrationFence(tx, snapshot.webhookFence, snapshot, op);
            if (automaticUntil !== undefined) {
              const { observerClock } = await import("./observer-inventory");
              if ((await observerClock(tx)) >= automaticUntil)
                throw unsentProviderDeadline("Git upgrade read expired");
            }
            if (Date.now() >= deadlineAt)
              throw unsentProviderDeadline("Repository operation deadline elapsed");
            if (send)
              scopedProviderSend(
                maintenance,
                snapshot,
                op,
                maintenance?.kind === "signing" && maintenance.automatic
                  ? maintenance.remoteId
                  : coverageFence?.integrationId,
                send,
              );
          }),
        ),
      dispatch,
      nonWaiting,
    );
  },
);

export async function assertProviderRuntime(
  tx: Tx,
  runtime: { id: string },
  accountId: string,
  runId?: string,
) {
  const runtimePredicate = eq(runtimes.id, runtime.id);
  const [current] = await acquireRowLocks(tx, {
    site: "provider dispatch runtime",
    ids: [runtime.id],
    lock: (db) =>
      db
        .select()
        .from(runtimes)
        .where(runtimePredicate)
        .for("share", { skipLocked: true })
        .limit(1),
    idOf: (row) => row.id,
    existing: async (_, db) =>
      (await db.select({ id: runtimes.id }).from(runtimes).where(runtimePredicate)).map(
        (row) => row.id,
      ),
  });
  const refusal = await runtimeDispatchRefusal(current, runtime.id, {
    connected: () => isRuntimeConnectedDb(tx, runtime.id),
    sessionReady: () =>
      localReadySessions(runId).some(
        (session) =>
          session.runtimeId === current?.id &&
          session.connectionId === current.activeConnectionId &&
          session.activeConnectionSeq === current.activeConnectionSeq,
      ),
    servesAccount: () => Promise.resolve(current?.accountId === accountId),
  });
  if (refusal) throw refusal;
  if (!current) throw new RuntimeRequiredError();
}

function remoteForgeReadCapability(op: ProviderOperation): "repository-bound-reads-v1" | undefined {
  switch (op.type) {
    case "resolveTagCommit":
    case "getCommentTarget":
    case "getPostingIdentity":
    case "postComment":
    case "findCommentByMarker":
    case "getPullRequestTarget":
    case "listOpenPullRequestsByHead":
    case "getCollaboratorPermission":
    case "getMemberAccessLevel":
      return "repository-bound-reads-v1";
  }
  return undefined;
}

function remoteCommandDigest(command: RuntimeCommandBody): string {
  return createHash("sha256")
    .update(JSON.stringify(runtimeCommandBodySchema.parse(command)))
    .digest("hex");
}
function checkRemoteOperation(
  anchor: RemoteAnchor,
  op: ProviderOperation,
  actor?: SetupActor,
  ci?: CiReadFence | RequestFence,
  maintenance?: ReturnType<typeof maintenanceRead>,
  reply = false,
) {
  // Automatic signing uses the frozen snapshot dispatch fence exclusively.
  if (maintenance && maintenance.kind !== "upgrade" && maintenance.automatic)
    throw new CoverageChangedError();
  if (reply) {
    if (
      !actor &&
      !ci &&
      !maintenance &&
      anchor.purpose === "automation" &&
      anchor.remoteId &&
      anchor.forgeRepoId &&
      (op.type === "getCommentTarget" ||
        op.type === "getPostingIdentity" ||
        op.type === "postComment" ||
        op.type === "findCommentByMarker") &&
      op.expectedRepositoryId === anchor.forgeRepoId
    )
      return;
    throw new CoverageChangedError();
  }
  if (anchor.purpose === "held_signing") {
    if (
      !actor &&
      !ci &&
      maintenanceMode() === "activation" &&
      maintenance?.kind === "signing" &&
      maintenance.runId === process.env.UNC_OBSERVER_RUN &&
      maintenance.accountId === anchor.accountId &&
      maintenance.remoteId === anchor.remoteId &&
      maintenance.forgeRepoId === anchor.forgeRepoId &&
      op.type === "branch_rules" &&
      op.branch === maintenance.branch &&
      op.expectedRepositoryId === anchor.forgeRepoId
    )
      return;
    throw new CoverageChangedError();
  }
  if (
    actor?.branchEdit &&
    (actor.onboarding || actor.recovery || !anchor.remoteId || op.type !== "checkBranch")
  )
    throw new CoverageChangedError();
  if (anchor.purpose !== (actor?.recovery ? "recovery" : "automation"))
    throw new CoverageChangedError();
  if (actor?.recovery && (!anchor.remoteId || !anchor.forgeRepoId || actor.onboarding))
    throw new CoverageChangedError();
  if (ci) {
    if (actor) throw new CoverageChangedError();
    if ("request" in ci) {
      if (
        op.type === "getPullRequest" &&
        op.number === ci.request.number &&
        op.expectedRepositoryId === anchor.forgeRepoId &&
        anchor.remoteId === ci.request.remoteId
      )
        return;
      throw new CoverageChangedError();
    }
    if (
      anchor.remoteId &&
      anchor.forgeRepoId &&
      ((op.type === "readCommitChecks" &&
        op.sha === ci.sha &&
        (anchor.provider !== "gitlab" ||
          (op.verifyEmptyCommit &&
            op.separatePipelines &&
            op.proveTagExclusions &&
            (op.pullRequestNumber === undefined) === (op.expectedPullRequestId === undefined)))) ||
        (op.type === "getPullRequestTarget" && anchor.provider === "gitlab") ||
        op.type === "readFailedJobDetails" ||
        op.type === "listCiJobArtifacts" ||
        op.type === "uploadCiArtifacts") &&
      op.expectedRepositoryId === anchor.forgeRepoId
    )
      return;
    throw new CoverageChangedError();
  }
  if (anchor.remoteId === null || actor?.recovery) {
    if (
      op.type === "probe" &&
      (anchor.kind === "github_app"
        ? op.expectedRepositoryId === anchor.forgeRepoId
        : op.expectedRepositoryId === undefined)
    )
      return;
    if (
      op.type === "verifyGitPatRepository" &&
      op.expectedRepositoryId &&
      (!anchor.forgeRepoId || op.expectedRepositoryId === anchor.forgeRepoId)
    ) {
      if (anchor.kind === "pat" && !op.bot) return;
      const grant = anchor.grant;
      if (
        anchor.kind === "gitlab_bot" &&
        grant &&
        op.bot?.kind === grant.kind &&
        op.bot.path === grant.path &&
        op.bot.userId === grant.userId
      )
        return;
    }
  } else if (
    (op.type === "checkUserPushAccess" ||
      op.type === "checkBranch" ||
      op.type === "listRepoFiles" ||
      op.type === "branch_rules" ||
      op.type === "getPullRequest" ||
      op.type === "findPullRequests") &&
    anchor.forgeRepoId &&
    op.expectedRepositoryId === anchor.forgeRepoId
  )
    return;
  else if (
    (op.type === "resolveTagCommit" ||
      op.type === "getCommentTarget" ||
      op.type === "getPullRequestTarget" ||
      op.type === "listOpenPullRequestsByHead" ||
      (op.type === "getCollaboratorPermission" && anchor.provider === "github") ||
      (op.type === "getMemberAccessLevel" && anchor.provider === "gitlab")) &&
    anchor.forgeRepoId &&
    /^[1-9][0-9]{0,19}$/.test(anchor.forgeRepoId) &&
    op.expectedRepositoryId === anchor.forgeRepoId
  )
    return;
  throw new CoverageChangedError();
}

// A replica without the full authority check must reject the descriptor as unknown.
const remoteDispatchPolicy = defineDispatchPolicy(
  "git-remote-read-v1",
  z.strictObject({
    maintenance: maintenanceReadSchema.optional(),
    runtime: z.strictObject({ id: z.string() }),
    anchor: z.lazy(() => remoteAnchorSchema),
    ciRead: z.lazy(() => z.union([ciReadFenceSchema, requestFenceSchema])).optional(),
    setupActor: setupActorSchema.optional(),
    historicalRead: historicalReadSchema.optional(),
    replyAttempt: z
      .strictObject({
        deletion: z.strictObject({ requestId: z.string(), token: z.string() }).optional(),
        lease: providerDispatchLeaseSchema,
        callBudgetMs: z.number().int().positive(),
      })
      .optional(),
    permissionAttempt: z
      .strictObject({
        lease: providerDispatchLeaseSchema,
        callBudgetMs: z.number().int().positive(),
      })
      .optional(),
    kid: z.string(),
    expiresAt: z.number().nullable(),
    op: providerOperationSchema,
    deadlineAt: z.number(),
    nonWaiting: z.literal(true).optional(),
    restartRead: z.literal(true).optional(),
    forgeCommandDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  async (
    { db, authority, command },
    {
      runtime,
      maintenance,
      anchor,
      ciRead,
      setupActor,
      historicalRead,
      permissionAttempt,
      replyAttempt,
      kid,
      expiresAt,
      op,
      deadlineAt,
      nonWaiting,
      restartRead,
      forgeCommandDigest,
    },
    dispatch,
  ) => {
    if (!dispatch) return;
    const deletion = replyAttempt?.deletion;
    if (deletion && op.type !== "findCommentByMarker" && op.type !== "getCommentTarget")
      throw new CoverageChangedError();
    checkRemoteOperation(anchor, op, setupActor, ciRead, maintenance, !!replyAttempt);
    if (runtime.id !== authority.runtimeId || (anchor.slot && anchor.slot.kid !== kid))
      throw new CoverageChangedError();
    const forgeCommand =
      !ciRead && remoteForgeReadCapability(op)
        ? (() => {
            const endpoint = new URL(effectiveGitRepoUrl(anchor.repoUrl));
            if (
              command?.type !== "ProviderOp" ||
              command.provider !== anchor.provider ||
              command.repoUrl !== (endpoint.pathname === "/" ? endpoint.origin : endpoint.href) ||
              command.token.kid !== kid ||
              !isDeepStrictEqual(command.op, op) ||
              remoteCommandDigest(command) !== forgeCommandDigest
            )
              throw new CoverageChangedError();
            return command;
          })()
        : null;
    return withUnsentDispatchContentionRetry(
      "remote provider dispatch",
      (send) =>
        withLockSite("remote provider dispatch", () =>
          db.transaction(async (tx) => {
            if (restartRead) await boundWait(tx);
            await lockRemoteCoverage(tx, anchor.accountId, {
              deletionOwned: !!deletion,
              sessionGate: async () => {
                if (historicalRead) await lockHistoricalRead(tx, anchor, historicalRead);
                if (setupActor) await lockRemoteSetupDispatch(tx, anchor, setupActor);
                await lockRuntimeAuthorityGates(tx, [runtime.id], "share", { noWait: true });
                await authority.assertHeld(tx);
              },
              nonWaiting: historicalRead || restartRead ? true : undefined,
            });
            await assertProviderRuntime(tx, runtime, anchor.accountId, maintenance?.runId);
            if (
              ciRead &&
              anchor.provider === "gitlab" &&
              !PINNED_GITLAB_CI.every((c) => runtimeHasCapability(runtime.id, c))
            )
              throw new RuntimeRequiredError();
            const [key] = await tx
              .select({
                status: accountKeys.status,
                retireRequestedAt: accountKeys.retireRequestedAt,
              })
              .from(accountKeys)
              .where(and(eq(accountKeys.accountId, anchor.accountId), eq(accountKeys.id, kid)));
            if (!key || key.status === "retired" || key.retireRequestedAt)
              throw new CoverageChangedError();
            if (replyAttempt) {
              const { lease, callBudgetMs } = replyAttempt;
              if (
                !anchor.projectId ||
                lease.owner.kind !== "outbox" ||
                historicalRead ||
                permissionAttempt
              )
                throw new CoverageChangedError();
              if (deletion) {
                const { checkDeletionReplyFrame } =
                  await import("@/server/integrations/forge/deletion-replies");
                await checkDeletionReplyFrame(tx, anchor, op, lease.owner, deletion, callBudgetMs);
              } else {
                const { checkReplyFrame } = await import("@/server/integrations/forge/reply-fence");
                await checkReplyFrame(
                  tx,
                  anchor,
                  op,
                  lease.owner.id,
                  lease.owner.claimToken,
                  lease.projectId === null,
                );
                await assertNormalProviderDispatch(tx, anchor.accountId, anchor.projectId);
              }
              const attempt = await assertProviderDispatchLease(tx, lease, {
                accountId: anchor.accountId,
                projectId: lease.projectId === null ? undefined : anchor.projectId,
              });
              if (attempt.remainingMs + PROVIDER_DISPATCH_MARGIN_MS < callBudgetMs)
                throw new ProviderDispatchLeaseExpired();
            }
            if (ciRead && "request" in ciRead) {
              if (
                command?.type !== "ProviderOp" ||
                !isDeepStrictEqual(command.op, op) ||
                command.provider !== anchor.provider
              )
                throw new CoverageChangedError();
              await assertRequest(tx, anchor, ciRead);
            } else if (ciRead)
              await assertCiRead(
                tx,
                anchor,
                ciRead,
                op.type === "getPullRequestTarget"
                  ? op.number
                  : op.type === "readCommitChecks"
                    ? op.pullRequestNumber
                    : undefined,
                op.type === "readCommitChecks" ? op.expectedPullRequestId : undefined,
              );
            if (setupActor?.branchEdit)
              await lockBranchTarget(tx, anchor, setupActor.branchEdit.version, true);
            const selection = deletion
              ? await (await import("./remote-connection")).originalReplySelection(tx, anchor)
              : null;
            const now =
              selection?.nowMs ??
              (await finishRemoteFence(
                tx,
                anchor,
                !setupActor?.recovery && op.type === "verifyGitPatRepository"
                  ? op.expectedRepositoryId
                  : undefined,
                "read",
                {
                  branchIndependent:
                    forgeCommand !== null ||
                    op.type === "resolveTagCommit" ||
                    (op.type === "checkBranch" && !setupActor?.branchEdit) ||
                    op.type === "checkUserPushAccess" ||
                    (anchor.remoteId !== null && op.type === "branch_rules")
                      ? true
                      : undefined,
                  expectedRecoveryVersion: setupActor?.recovery?.version,
                },
              ));
            if (permissionAttempt) {
              if (
                op.type !== "checkUserPushAccess" ||
                setupActor ||
                historicalRead ||
                !anchor.projectId ||
                permissionAttempt.lease.owner.kind !== "effect"
              )
                throw new CoverageChangedError();
              await assertNormalProviderDispatch(tx, anchor.accountId, anchor.projectId);
              const attempt = await assertProviderDispatchLease(tx, permissionAttempt.lease, {
                accountId: anchor.accountId,
                projectId: anchor.projectId,
              });
              if (
                attempt.remainingMs + PROVIDER_DISPATCH_MARGIN_MS <
                permissionAttempt.callBudgetMs
              )
                throw new ProviderDispatchLeaseExpired();
            }
            if (forgeCommand && anchor.kind !== "github_app") {
              const { envelope } =
                selection ??
                (await currentRemoteSelection(tx, anchor, {
                  branchIndependent: true,
                }));
              if (!isDeepStrictEqual(forgeCommand.token, envelope))
                throw new CoverageChangedError();
            }
            if (setupActor?.branchEdit && now >= setupActor.branchEdit.deadline)
              throw new CoverageChangedError();
            if (expiresAt !== null && now >= expiresAt) throw new CoverageChangedError();
            if (Date.now() >= deadlineAt)
              throw unsentProviderDeadline("Repository operation deadline elapsed");
            if (send)
              scopedProviderSend(maintenance, anchor, op, anchor.remoteId ?? undefined, send);
          }),
        ),
      dispatch,
      historicalRead || restartRead ? true : nonWaiting,
    );
  },
);

async function releasePossible(db: AppDb, id: string) {
  const { releasePinnedAttempt } = await import("@/server/engine/results/pr-operation-ledger");
  await db.transaction((tx) => releasePinnedAttempt(tx, id, "possible"));
}

const pinnedPolicy = defineDispatchPolicy(
  PINNED_PR_POLICY,
  z.strictObject({
    runtime: z.strictObject({ id: z.string() }),
    anchor: z.lazy(() => remoteAnchorSchema),
    call: z.lazy(() => pinnedCallSchema),
    lease: providerDispatchLeaseSchema.optional(),
    digest: z.string(),
    deadlineAt: z.number(),
    kid: z.string(),
    expiresAt: z.number().nullable(),
  }),
  async (
    { db, authority, command },
    { runtime, anchor, call, lease, digest, deadlineAt, kid, expiresAt },
    dispatch,
  ) => {
    const ref = call.owner.producer.effect;
    if (
      !dispatch ||
      command?.type !== "ProviderOp" ||
      !command.pinnedPublication ||
      hashTaskStatePayload(command) !== digest ||
      runtime.id !== authority.runtimeId ||
      command.provider !== anchor.provider ||
      command.repoUrl !== new URL(effectiveGitRepoUrl(anchor.repoUrl)).href ||
      command.token.kid !== kid ||
      (anchor.slot && anchor.slot.kid !== kid) ||
      (call.owner.producer.kind === "member" && call.owner.producer.claim !== null
        ? lease?.owner.kind !== "member_merge" ||
          lease.owner.id !== call.owner.producer.commandId ||
          lease.owner.claimToken !== call.owner.producer.claim
        : ref
          ? lease?.owner.kind !== "effect" ||
            lease.owner.id !== ref.id ||
            lease.owner.leaseToken !== ref.leaseToken
          : !!lease)
    )
      throw new CoverageChangedError();
    const witness = { sent: false };
    const run = (promote: boolean) =>
      withLockSite("pinned publication dispatch", () =>
        db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, anchor.accountId, {
            sessionGate: async () => {
              await lockRuntimeAuthorityGates(tx, [runtime.id], "share", { noWait: true });
              await authority.assertHeld(tx);
            },
          });
          await assertProviderRuntime(tx, runtime, anchor.accountId);
          await validatePinnedCall(tx, anchor, call, command.op, promote);
          const [key] = await tx
            .select()
            .from(accountKeys)
            .where(and(eq(accountKeys.accountId, anchor.accountId), eq(accountKeys.id, kid)));
          if (!key || key.status === "retired" || key.retireRequestedAt)
            throw new CoverageChangedError();
          if (lease) {
            const timing = await assertProviderDispatchLease(tx, lease, {
              accountId: anchor.accountId,
              projectId: call.owner.projectId,
            });
            if (timing.remainingMs + PROVIDER_DISPATCH_MARGIN_MS < command.deadlineMs)
              throw new ProviderDispatchLeaseExpired();
          }
          const now = await finishRemoteFence(tx, anchor, undefined, "read", {
            branchIndependent: true,
          });
          if ((expiresAt !== null && now >= expiresAt) || Date.now() >= deadlineAt)
            throw new CoverageChangedError();
          if (!promote) {
            dispatch();
            witness.sent = true;
          }
        }),
      );
    const create = command.op.type === "createPullRequest";
    if (create) await run(true);
    try {
      await run(false);
    } catch (error) {
      // Only the promotion winner reaches this catch. A commit error after send is ambiguous.
      if (create && !witness.sent && call.operationId) await releasePossible(db, call.operationId);
      throw error;
    }
  },
);

function checkBaseProvisionOperation(
  anchor: RemoteAnchor,
  recipe: BaseBranchProvisionPayload,
  op: ProviderOperation,
) {
  const bound = recipe.bound;
  const owner = bound?.repositoryOwner;
  if (
    !bound ||
    !owner ||
    !anchor.remoteId ||
    anchor.purpose !== "automation" ||
    anchor.remoteId !== bound.remoteId ||
    anchor.repoUrl !== recipe.repoUrl ||
    anchor.provider !== owner.provider ||
    anchor.forgeRepoId !== owner.repositoryId ||
    anchor.projectId !== recipe.projectId ||
    (op.type !== "checkBranch" && op.type !== "pushBranch" && op.type !== "branch_rules") ||
    op.expectedRepositoryId !== owner.repositoryId ||
    (op.type === "pushBranch"
      ? op.branchName !== recipe.branch || op.baseShaOrRef !== boundBaseProvisionSource(recipe)
      : op.branch !== recipe.branch)
  )
    throw new CoverageChangedError();
}

/** The physical sender validates the exact effect recipe and automation grant together. */
const remoteProvisionDispatchPolicy = defineDispatchPolicy(
  "git-remote-base-provision-v1",
  z.strictObject({
    runtime: z.strictObject({ id: z.string() }),
    anchor: z.lazy(() => remoteAnchorSchema),
    kid: z.string(),
    expiresAt: z.number().nullable(),
    op: providerOperationSchema,
    taskId: z.string(),
    recipe: baseBranchProvisionPayloadSchema,
    lease: providerDispatchLeaseSchema,
    callBudgetMs: z.number().int().positive(),
    deadlineAt: z.number(),
    nonWaiting: z.literal(true).optional(),
  }),
  async (
    { db, authority },
    {
      runtime,
      anchor,
      kid,
      expiresAt,
      op,
      taskId,
      recipe,
      lease,
      callBudgetMs,
      deadlineAt,
      nonWaiting,
    },
    dispatch,
  ) => {
    if (!dispatch) return;
    checkBaseProvisionOperation(anchor, recipe, op);
    if (
      runtime.id !== authority.runtimeId ||
      lease.owner.kind !== "effect" ||
      (anchor.slot && anchor.slot.kid !== kid)
    )
      throw new CoverageChangedError();
    const effectId = lease.owner.id;
    const { assertSelectedBaseProvisionRecipe } =
      await import("@/server/task-state/goal-base-provision-intent");
    return withUnsentDispatchContentionRetry(
      "base branch provision dispatch",
      (send) =>
        withLockSite("base branch provision dispatch", () =>
          db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, anchor.accountId, {
              sessionGate: async () => {
                await lockRuntimeAuthorityGates(tx, [runtime.id], "share", { noWait: true });
                await authority.assertHeld(tx);
              },
            });
            await assertProviderRuntime(tx, runtime, anchor.accountId);
            const projectId = recipe.projectId;
            // Project and remote before task and effect, the same prefix as setup saves.
            await finishRemoteFence(tx, anchor, undefined, "read", { branchIndependent: true });
            await assertNormalProviderDispatch(tx, anchor.accountId, projectId);
            const [task] = await tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
              .for(TASK_ROW_LOCK, { noWait: true })
              .limit(1);
            if (!task) throw new CoverageChangedError();
            try {
              await assertSelectedBaseProvisionRecipe(tx, task, recipe);
            } catch (error) {
              if (error instanceof TRPCError) throw new CoverageChangedError();
              throw error;
            }
            const attempt = await assertProviderDispatchLease(tx, lease, {
              accountId: anchor.accountId,
              projectId,
            });
            const [effect] = await tx
              .select({ payload: taskEffects.payload })
              .from(taskEffects)
              .innerJoin(
                taskStates,
                and(
                  eq(taskStates.taskId, taskEffects.taskId),
                  eq(taskStates.cycle, taskEffects.originCycle),
                ),
              )
              .where(
                and(
                  eq(taskEffects.id, effectId),
                  eq(taskEffects.taskId, taskId),
                  eq(taskEffects.effectKind, "base_branch_provision"),
                  eq(taskEffects.target, recipe.branch),
                ),
              )
              .limit(1);
            if (!effect || !isDeepStrictEqual(effect.payload, recipe))
              throw new CoverageChangedError();
            if (attempt.remainingMs + PROVIDER_DISPATCH_MARGIN_MS < callBudgetMs)
              throw new ProviderDispatchLeaseExpired();
            const [key] = await tx
              .select({
                status: accountKeys.status,
                retireRequestedAt: accountKeys.retireRequestedAt,
                now: sql<number>`extract(epoch from clock_timestamp()) * 1000`.mapWith(Number),
              })
              .from(accountKeys)
              .where(and(eq(accountKeys.accountId, anchor.accountId), eq(accountKeys.id, kid)))
              .limit(1);
            if (
              !key ||
              key.status === "retired" ||
              key.retireRequestedAt ||
              (expiresAt !== null && key.now >= expiresAt)
            )
              throw new CoverageChangedError();
            if (Date.now() >= deadlineAt)
              throw unsentProviderDeadline("Repository operation deadline elapsed");
            const session = localRuntimePresence().find(
              (candidate) =>
                candidate.runtimeId === runtime.id &&
                candidate.connectionId === authority.connectionId &&
                candidate.activeConnectionSeq === authority.activeConnectionSeq,
            );
            if (
              !session?.ready ||
              !REPOSITORY_BOUND_PROVISION_CAPABILITIES.every((capability) =>
                session.capabilities.includes(capability),
              )
            )
              throw new RuntimeRequiredError(undefined, { mutationUnsent: true });
            send?.();
          }),
        ),
      dispatch,
      nonWaiting,
    );
  },
);
