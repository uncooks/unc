import type { RequestFence } from "@/server/integrations/forge/request-schema";
import { withDbRetry } from "@/server/db/retry";
import type { PinnedCall } from "@/server/engine/results/pinned-publication-fence";
import { lockBranchTarget } from "./remote-settings-lock";
import {
  executionFetchCredentialWitnessSchema,
  type ExecutionFetchCredentialWitness,
} from "./remote-credential-contract";
import { createHash } from "node:crypto";
import type { BaseBranchProvisionPayload } from "@/lib/task-state/first-start-provision";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import {
  assertAccountNotDeleting,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import {
  accountIntegrations,
  accountKeys,
  accounts,
  projects,
  members,
  projectGitRemotes,
  secrets,
} from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { Tx } from "@/server/task-state/tx";
import { coverageSource } from "./connection";
import { CoverageChangedError } from "./coverage-changed-error";
import {
  validateGitCredentialEnvelope,
  type GitCredentialIssueInput,
  type ResolvedGitCredential,
  type GitActor,
} from "./credentials";
import { GitProviderError, ProjectRepositoryMismatchError } from "./errors";
import {
  lockGithubAppCredentialGeneration,
  readGithubAppCredentialGeneration,
} from "./github-app/config";
import { resolveLinkedUserPushCredential } from "./linked-user";
import { narrowsPatMembership } from "./pat-verification";
import { lockHistoricalRead, type HistoricalRead } from "./historical-read";
import { RuntimeGitProvider } from "./provider";
import type { ConfidentialForgeChannel } from "@/server/integrations/forge/channel-read-schema";
import type { ForgeOperationOptions } from "./provider-types";
import {
  lockProjectCoverage,
  currentRemoteSelection,
  originalReplySelection,
  finishRemoteFence,
  lockRemoteCoverage,
  readRemoteCredentialConnectionAndAnchor,
  requireRemoteSelection,
  type RemoteAnchor,
  type RemoteRef,
  type RemoteSelection,
  type SetupRequest,
} from "./remote-connection";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import type { PinnedExecutionRepository } from "./task-repository";
import {
  historicalRepositoryCoordinates,
  recoveryVersion,
  matchesRepositoryRoute,
  readTaskPinnedRepository,
  recordRepositoryObservationsInTransaction,
  type RepositoryObservation,
} from "./repository-conflict";
import {
  canRecover,
  lockSetupDispatch,
  lockRemoteSetupDispatch,
  type SetupActor,
} from "./setup-actor";
import { assertUserCredentialFence } from "./user-credential-fence";
export type { ExecutionFetchCredentialWitness } from "./remote-credential-contract";

import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  remoteHookCredentialWitnessSchema,
  remoteHookTargetSchema,
  type PreparedRemoteHookAdmin,
  type RemoteHookCredentialWitness,
} from "./remote-hook-contracts";
import { checkDeletionReplyFrame } from "@/server/integrations/forge/deletion-replies";
import { repairRepositoryRollovers } from "../engine/results/conversation-branch-rollover";

export function remoteHookWitness(anchor: RemoteAnchor) {
  if (!anchor.slot || anchor.kind === "github_app" || anchor.purpose !== "webhook_admin")
    return null;
  return remoteHookCredentialWitnessSchema.parse({
    kind: anchor.kind === "pat" ? "git_pat" : "gitlab_bot",
    integrationId: anchor.integrationId,
    lifecycleRevision: anchor.lifecycleRevision,
    accessRevision: anchor.accessRevision,
    slot: anchor.slot,
  });
}

export async function remoteHookCredential(
  db: AppDbOrTx,
  selection: RemoteSelection | null,
): Promise<{ credential: ResolvedGitCredential; credentialWitness: RemoteHookCredentialWitness }> {
  if (!selection) throw new CoverageChangedError();
  const { anchor, envelope } = selection;
  const credentialWitness = remoteHookWitness(anchor);
  if (!envelope || !credentialWitness || anchor.kind === "github_app")
    throw new CoverageChangedError();
  const { integrationId, lifecycleRevision, accessRevision, slot } = credentialWitness;
  const coverageFence = { integrationId, lifecycleRevision, accessRevision };
  await validateGitCredentialEnvelope(db, {
    accountId: anchor.accountId,
    repoUrl: anchor.repoUrl,
    envelope,
  });
  const identity = { secretId: slot.secretId, secretUpdatedAt: slot.updatedAt };
  return {
    credentialWitness,
    credential: {
      envelope,
      principal: anchor.kind,
      authScheme: anchor.provider === "github" ? "github_token" : "gitlab_private_token",
      expiresAt: anchor.expiresAt ? new Date(anchor.expiresAt) : null,
      coverageFence,
      authority:
        anchor.kind === "pat"
          ? { kind: "pat", ...identity }
          : { kind: "bot", integrationId, coverageFence, ...identity },
    },
  };
}

export async function prepareRemoteHookAdmin(
  db: AppDb,
  ref: RemoteRef,
): Promise<PreparedRemoteHookAdmin> {
  const selection = await requireRemoteSelection(db, ref, "webhook_admin");
  const { anchor } = selection;
  const target = remoteHookTargetSchema.parse({
    accountId: anchor.accountId,
    projectId: anchor.projectId,
    remoteId: anchor.remoteId,
    repoUrl: anchor.repoUrl,
    provider: anchor.provider,
    forgeRepoId: anchor.forgeRepoId,
    origin: repositoryCoordinates(anchor.repoUrl).origin,
  });
  return { target, anchor, ...(await remoteHookCredential(db, selection)) };
}

const branchIndependent = { branchIndependent: true } as const;

export async function pinnedPushProbeCredential(db: AppDb, anchor: RemoteAnchor) {
  return issue(db, anchor, { op: "provider_read", actor: null }, branchIndependent);
}

async function issue(
  db: AppDb,
  anchor: RemoteAnchor,
  input: GitCredentialIssueInput,
  options?: { branchIndependent?: true; deletion?: boolean },
): Promise<ResolvedGitCredential> {
  const { candidate, envelope } = options?.deletion
    ? await originalReplySelection(db, anchor)
    : await currentRemoteSelection(db, anchor, options);
  if (input.fresh && anchor.kind !== "github_app") throw new CoverageChangedError();
  if (candidate?.kind === "github_app") {
    const credential = await coverageSource(candidate.kind).issueCredential(db, candidate, {
      ...input,
      mintOnMiss:
        !input.mintFence && anchor.projectId && anchor.remoteId && !options?.deletion
          ? (send, generation) =>
              db.transaction(async (tx) => {
                if (!anchor.projectId) throw new CoverageChangedError();
                await lockProjectCoverage(tx, anchor.accountId, [anchor.projectId], {
                  nonWaiting: true,
                });
                if (
                  generation !== undefined &&
                  (await lockGithubAppCredentialGeneration(tx, { noWait: true })) !== generation
                )
                  throw new CoverageChangedError();
                await finishRemoteFence(tx, anchor, undefined, "read", options);
                send();
              })
          : undefined,
      requirePush: input.op === "push",
    });
    return credential;
  }
  if (!envelope || !anchor.slot || anchor.kind === "github_app") throw new CoverageChangedError();
  const { integrationId, lifecycleRevision, accessRevision } = anchor;
  const coverageFence = { integrationId, lifecycleRevision, accessRevision };
  const identity = { secretId: anchor.slot.secretId, secretUpdatedAt: anchor.slot.updatedAt };
  await validateGitCredentialEnvelope(db, {
    accountId: anchor.accountId,
    repoUrl: anchor.repoUrl,
    envelope,
  });
  return {
    envelope,
    authScheme: anchor.provider === "github" ? "github_token" : "gitlab_private_token",
    principal: anchor.kind,
    expiresAt: anchor.expiresAt ? new Date(anchor.expiresAt) : null,
    coverageFence,
    authority:
      anchor.kind === "pat"
        ? { kind: "pat", ...identity }
        : { kind: "bot", integrationId, coverageFence, ...identity },
  };
}

export async function pinnedCiProvider(
  db: AppDb,
  anchor: RemoteAnchor,
  fence: import("@/server/integrations/forge/ci-pinned-fence").CiReadFence | RequestFence,
  onRequestResponse?: () => void,
) {
  await currentRemoteSelection(db, anchor);
  return provider(db, anchor, undefined, { kind: "ci", fence, onRequestResponse });
}

// The provider closes over the original authority; a retry cannot switch to a new winner.
function provider(
  db: AppDb,
  anchor: RemoteAnchor,
  onUsed?: (credential: ResolvedGitCredential) => void,
  options?:
    | { kind: "publication"; call: PinnedCall }
    | {
        kind: "reply";
        options: ForgeOperationOptions;
        deletion?: { requestId: string; token: string };
      }
    | {
        kind: "forge";
        branchIndependent?: true;
        confidentialChannel?: ConfidentialForgeChannel;
        readOptions:
          | (Pick<ForgeOperationOptions, "deadlineAt" | "signal"> & { startRead?: true })
          | undefined;
      }
    | {
        kind: "ci";
        onRequestResponse?: () => void;
        fence: import("@/server/integrations/forge/ci-pinned-fence").CiReadFence | RequestFence;
      }
    | { kind: "execution"; taskId?: string; recipe?: BaseBranchProvisionPayload }
    | { kind: "setup"; actor?: SetupActor; historicalRead?: HistoricalRead },
) {
  const publication = options?.kind === "publication" ? options.call : undefined;
  const selected = options?.kind === "execution" ? options : undefined;
  const setup = options?.kind === "setup" ? options : undefined;
  const historicalRead = setup?.historicalRead;
  const setupActor = setup?.actor;
  const deletion = options?.kind === "reply" ? options.deletion : undefined;
  const mintFence: GitCredentialIssueInput["mintFence"] =
    deletion && options?.kind === "reply"
      ? (send) =>
          db.transaction(async (tx) => {
            const lease = options.options.dispatchLease;
            if (lease?.owner.kind !== "outbox") throw new CoverageChangedError();
            await lockRemoteCoverage(tx, anchor.accountId, {
              deletionOwned: true,
              nonWaiting: true,
            });
            await checkDeletionReplyFrame(tx, anchor, null, lease.owner, deletion, 1);
            send();
          })
      : historicalRead || setupActor?.recovery || setupActor?.branchEdit
        ? (send) =>
            db.transaction(async (tx) => {
              await lockRemoteCoverage(tx, anchor.accountId, {
                sessionGate: setupActor
                  ? () => lockRemoteSetupDispatch(tx, anchor, setupActor)
                  : undefined,
                nonWaiting: true,
              });
              if (historicalRead) await lockHistoricalRead(tx, anchor, historicalRead);
              if (setupActor?.branchEdit)
                await lockBranchTarget(tx, anchor, setupActor.branchEdit.version, true);
              const now = await finishRemoteFence(tx, anchor, undefined, "read", {
                expectedRecoveryVersion: setupActor?.recovery?.version,
              });
              if (setupActor?.branchEdit && now >= setupActor.branchEdit.deadline)
                throw new CoverageChangedError();
              send();
            })
        : undefined;
  return new RuntimeGitProvider(
    db,
    {
      remote: anchor,
      confidentialChannel: options?.kind === "forge" ? options.confidentialChannel : undefined,
      reply: options?.kind === "reply",
      replyDeletion: deletion,
      publication,
      onRequestResponse: options?.kind === "ci" ? options.onRequestResponse : undefined,
      ciRead: options?.kind === "ci" ? options.fence : undefined,
      setupActor,
      taskId: publication?.owner.taskId ?? selected?.taskId,
      ...(selected?.recipe && selected.taskId
        ? { baseProvision: { taskId: selected.taskId, recipe: selected.recipe } }
        : {}),
      accountId: anchor.accountId,
      projectId: anchor.projectId ?? undefined,
      provider: anchor.provider,
      repoUrl: anchor.repoUrl,
      forgeRepoId: anchor.forgeRepoId,
      resolve: (op, operation, fresh, targetKind, reader) =>
        operation === "probe" && anchor.kind === "github_app"
          ? issue(db, anchor, {
              op: "push",
              operation: "push",
              actor: null,
              fresh: true,
              mintFence,
            })
          : issue(
              reader ?? db,
              anchor,
              { op, operation, fresh, actor: null, targetKind, mintFence },
              deletion
                ? { branchIndependent: true, deletion: true }
                : publication ||
                    options?.kind === "reply" ||
                    selected ||
                    operation === "checkUserPushAccess" ||
                    (options?.kind === "forge" && options.branchIndependent)
                  ? branchIndependent
                  : undefined,
            ),
      onCredentialUsed: (_, credential) => onUsed?.(credential),
    },
    {
      ...(options?.kind === "forge" ? options.readOptions : {}),
      ...(options?.kind === "reply" ? options.options : {}),
      readOnly: deletion
        ? true
        : options?.kind === "reply"
          ? false
          : publication
            ? publication.owner.producer.kind === "archive"
            : !selected?.recipe,
      historicalRead,
    },
  );
}

export function deletionReplyReader(
  db: AppDb,
  anchor: RemoteAnchor,
  options: ForgeOperationOptions,
  deletion: { requestId: string; token: string },
): Pick<RuntimeGitProvider, "findCommentByMarker" | "getCommentTarget"> {
  return provider(db, anchor, undefined, { kind: "reply", options, deletion });
}

export function createRemoteReplyProvider(
  db: AppDb,
  anchor: RemoteAnchor,
  options: ForgeOperationOptions,
) {
  if (options.dispatchLease?.owner.kind !== "outbox") throw new CoverageChangedError();
  return provider(db, anchor, undefined, { kind: "reply", options });
}

export function pinnedProvider(
  db: AppDb,
  anchor: RemoteAnchor,
  call: PinnedCall,
): Pick<
  RuntimeGitProvider,
  | "findPullRequests"
  | "getPullRequestStatus"
  | "mergePullRequest"
  | "updatePullRequest"
  | "recoverBranch"
  | "readForgeItem"
  | "createPullRequest"
  | "requestReviewers"
> {
  return provider(db, anchor, undefined, { kind: "publication", call });
}

export async function observeDefaultBranch(
  db: AppDb,
  anchor: RemoteAnchor,
  actor: SetupActor & { branchEdit: NonNullable<SetupActor["branchEdit"]> },
  branch: string,
) {
  let used: ResolvedGitCredential | undefined;
  const { exists } = await provider(
    db,
    anchor,
    (credential) => {
      used = credential;
    },
    { kind: "setup", actor },
  ).checkBranch(branch);
  if (!used) throw new CoverageChangedError();
  return { exists, credential: used };
}

/** @public Only repository-bound reads are admitted, including on relay. An expected anchor prevents reselection. */
export async function createRemoteProvider(
  db: AppDb,
  ref: RemoteRef,
  expectedAnchor?: RemoteAnchor,
  options?: Pick<ForgeOperationOptions, "deadlineAt" | "signal"> & {
    branchIndependent?: true;
    confidentialChannel?: ConfidentialForgeChannel;
    startRead?: true;
  },
): Promise<
  Pick<
    RuntimeGitProvider,
    | "listForgeItems"
    | "readForgeItem"
    | "getPullRequestStatus"
    | "findPullRequests"
    | "checkUserPushAccess"
    | "checkBranch"
    | "listFiles"
    | "branchRules"
    | "branchPolicyEvidence"
    | "repository"
    | "resolveTagCommit"
    | "getCommentTarget"
    | "getPullRequestTarget"
    | "listOpenPullRequestsByHead"
    | "getCollaboratorPermission"
    | "getMemberAccessLevel"
  >
> {
  if (expectedAnchor) {
    if (
      expectedAnchor.accountId !== ref.accountId ||
      expectedAnchor.projectId !== ref.projectId ||
      expectedAnchor.remoteId !== ref.remoteId ||
      expectedAnchor.purpose !== "automation"
    )
      throw new CoverageChangedError();
    const { branchIndependent, confidentialChannel, ...readOptions } = options ?? {};
    await currentRemoteSelection(db, expectedAnchor, { branchIndependent });
    return provider(db, expectedAnchor, undefined, {
      kind: "forge",
      branchIndependent,
      confidentialChannel,
      readOptions,
    });
  }
  if (options?.confidentialChannel) throw new CoverageChangedError();
  const { anchor } = await requireRemoteSelection(db, ref);
  return provider(db, anchor, undefined, { kind: "forge", readOptions: options });
}

export interface SelectedBranchProvider {
  anchor: RemoteAnchor;
  tryStaticStartPat?: true;
  provider: Pick<
    RuntimeGitProvider,
    "branchRules" | "branchPolicyEvidence" | "checkBranch" | "checkStartBranch" | "pushBranch"
  >;
}

/** Exact selected remote only. Mutation remains guarded by its recipe and live effect lease. */
export async function createSelectedBranchProvider(
  db: AppDb,
  selected: PinnedExecutionRepository,
  recipe?: BaseBranchProvisionPayload,
): Promise<SelectedBranchProvider> {
  const { anchor } = await requireRemoteSelection(db, selected.ref);
  return bindSelectedBranchProvider(db, selected, anchor, recipe);
}

/** Pinned Start uses one matching advisory readiness and credential snapshot. Its
 * provider still obtains independent reservation and socket authority. */
export async function readSelectedStartBranch(db: AppDb, selected: PinnedExecutionRepository) {
  const resolved = await readRemoteCredentialConnectionAndAnchor(db, selected.ref, true);
  return {
    connection: resolved?.connection ?? null,
    provider: (owner: AppDb) =>
      bindSelectedBranchProvider(
        owner,
        selected,
        resolved?.anchor ?? null,
        undefined,
        resolved?.tryStaticStartPat,
      ),
  };
}

function bindSelectedBranchProvider(
  db: AppDb,
  selected: PinnedExecutionRepository,
  anchor: RemoteAnchor | null,
  recipe?: BaseBranchProvisionPayload,
  tryStaticStartPat?: boolean,
): SelectedBranchProvider {
  if (
    !anchor ||
    anchor.repoUrl !== selected.repoUrl ||
    anchor.provider !== selected.verifiedOwner.provider ||
    anchor.forgeRepoId !== selected.verifiedOwner.repositoryId
  )
    throw new CoverageChangedError();
  return {
    anchor,
    ...(tryStaticStartPat ? { tryStaticStartPat: true as const } : {}),
    provider: provider(db, anchor, undefined, {
      kind: "execution",
      taskId: selected.taskWitness?.id,
      recipe,
    }),
  };
}

/** @public Transient, not a write to the project/branch cache. */
export async function checkRemoteBranch(db: AppDb, ref: RemoteRef) {
  const { anchor } = await requireRemoteSelection(db, ref);
  if (!anchor.defaultBranch) throw new CoverageChangedError();
  const { requiresSignedCommits } = await provider(db, anchor).branchRules(anchor.defaultBranch);
  await currentRemoteSelection(db, anchor);
  return {
    ...ref,
    forgeRepoId: anchor.forgeRepoId,
    branch: anchor.defaultBranch,
    requiresSignedCommits,
  };
}

type GitUse = "fetch" | "push" | "webhook_admin";
interface PreparedCredential {
  anchor: RemoteAnchor;
  operation: GitUse;
  credential: ResolvedGitCredential;
}

/** @public Preparation alone never authorizes a socket send. */
export async function prepareRemoteCredential(
  db: AppDb,
  ref: RemoteRef,
  operation: GitUse,
  actor: GitActor = null,
): Promise<PreparedCredential> {
  const { anchor } = await requireRemoteSelection(
    db,
    ref,
    operation === "webhook_admin" ? "webhook_admin" : "automation",
  );
  if (operation === "push" && actor) {
    const user = await resolveLinkedUserPushCredential(
      db,
      {
        id: ref.projectId,
        accountId: anchor.accountId,
        repoUrl: anchor.repoUrl,
        gitProvider: anchor.provider,
      },
      actor,
      false,
      undefined,
      provider(db, anchor),
    );
    if (user) {
      const prepared = { anchor, operation, credential: user } as const;
      await db.transaction((tx) => assertRemoteCredential(tx, prepared));
      return prepared;
    }
  }
  return {
    anchor,
    operation,
    credential: await issue(
      db,
      anchor,
      { op: operation, actor },
      operation === "push" ? branchIndependent : undefined,
    ),
  };
}

/** @public Only renewable installation credentials can retry a refusal. */
export async function renewRemoteCredential(
  db: AppDb,
  prepared: PreparedCredential,
): Promise<PreparedCredential> {
  const { anchor, operation, credential } = prepared;
  if (credential.principal !== "github_app" || anchor.kind !== "github_app")
    throw new CoverageChangedError();
  const options = operation === "push" ? branchIndependent : undefined;
  const renewed = await issue(db, anchor, { op: operation, fresh: true, actor: null }, options);
  await currentRemoteSelection(db, anchor, options);
  return { anchor, operation, credential: renewed };
}

/** @public First lock in a caller-owned transaction. Retain the grant behind a linked permission check. */
export async function assertRemoteCredential(
  tx: Tx,
  { anchor, credential, operation }: PreparedCredential,
) {
  await lockRemoteCoverage(tx, anchor.accountId);
  await assertUserCredentialFence(tx, credential.principal, credential.userFence);
  await validateGitCredentialEnvelope(tx, {
    accountId: anchor.accountId,
    repoUrl: anchor.repoUrl,
    envelope: credential.envelope,
  });
  const now = await finishRemoteFence(
    tx,
    anchor,
    undefined,
    "read",
    operation === "push" ? branchIndependent : undefined,
  );
  if (credential.expiresAt && credential.expiresAt.getTime() <= now)
    throw new CoverageChangedError();
}

export interface ExecutionFetchCredential {
  anchor: RemoteAnchor;
  witness: ExecutionFetchCredentialWitness;
  envelope: SealedEnvelope;
  authScheme: "github_token" | "gitlab_private_token";
  expiresAt: Date | null;
}

function assertExecutionAnchor(
  target: PinnedExecutionRepository,
  anchor: RemoteAnchor,
  transportUrl: string,
) {
  const { ref, verifiedOwner } = target;
  if (
    anchor.accountId !== ref.accountId ||
    anchor.projectId !== ref.projectId ||
    anchor.remoteId !== ref.remoteId ||
    anchor.provider !== verifiedOwner.provider ||
    anchor.forgeRepoId !== verifiedOwner.repositoryId ||
    anchor.purpose !== "automation" ||
    effectiveGitRepoUrl(anchor.repoUrl) !== target.repoUrl ||
    !sameRepositoryUrl(transportUrl, target.repoUrl, anchor.provider)
  )
    throw new CoverageChangedError();
}

// Authority evidence, not a second repository selector. Project defaults are
// deliberately absent: only the saved task pair binds a converted launch.
function executionTaskBinding(target: PinnedExecutionRepository): string | undefined {
  return target.taskWitness === undefined
    ? undefined
    : createHash("sha256")
        .update(JSON.stringify([target.ref.remoteId, target.baseBranch, target.taskWitness]))
        .digest("hex");
}

/** @public Rebuild the original anchor using independently resolved checkout ownership. */
export function restoreExecutionFetchCredential(
  target: PinnedExecutionRepository,
  witness: ExecutionFetchCredentialWitness,
  envelope: SealedEnvelope,
  transportUrl = target.repoUrl,
): ExecutionFetchCredential {
  const parsed = executionFetchCredentialWitnessSchema.parse(witness);
  const anchor = { ...parsed.anchor, remoteId: target.ref.remoteId };
  assertExecutionAnchor(target, anchor, transportUrl);
  if (
    parsed.taskBinding !== executionTaskBinding(target) ||
    parsed.transportUrl !== transportUrl ||
    parsed.kid !== envelope.kid ||
    (anchor.slot !== null && anchor.slot.kid !== envelope.kid)
  )
    throw new CoverageChangedError();
  return {
    anchor,
    witness: parsed,
    envelope,
    authScheme: anchor.provider === "github" ? "github_token" : "gitlab_private_token",
    expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
  };
}

function retainExecutionFetchCredential(
  target: PinnedExecutionRepository,
  anchor: RemoteAnchor,
  credential: ResolvedGitCredential,
  transportUrl: string,
) {
  const { remoteId, ...evidence } = anchor;
  if (remoteId !== target.ref.remoteId) throw new CoverageChangedError();
  const witness = executionFetchCredentialWitnessSchema.parse({
    anchor: evidence,
    kid: credential.envelope.kid,
    transportUrl,
    expiresAt: credential.expiresAt?.toISOString() ?? null,
    taskBinding: executionTaskBinding(target),
  });
  if (credential.principal !== anchor.kind) throw new CoverageChangedError();
  return restoreExecutionFetchCredential(target, witness, credential.envelope, transportUrl);
}

/** A new wake can choose the currently eligible credential; a reissue cannot. */
export async function prepareExecutionFetchCredential(
  db: AppDb,
  target: PinnedExecutionRepository,
  actor: GitActor = null,
  transportUrl = target.repoUrl,
) {
  const { anchor } = await requireRemoteSelection(db, target.ref);
  assertExecutionAnchor(target, anchor, transportUrl);
  const credential = await issue(db, anchor, { op: "fetch", actor }, branchIndependent);
  return retainExecutionFetchCredential(target, anchor, credential, transportUrl);
}

export async function renewExecutionFetchCredential(
  db: AppDb,
  target: PinnedExecutionRepository,
  original: ExecutionFetchCredential,
) {
  const { anchor, witness } = original;
  const transportUrl = witness.transportUrl;
  assertExecutionAnchor(target, anchor, transportUrl);
  if (anchor.kind !== "github_app") throw new CoverageChangedError();
  const credential = await issue(
    db,
    anchor,
    { op: "fetch", actor: null, fresh: true },
    branchIndependent,
  );
  return retainExecutionFetchCredential(target, anchor, credential, transportUrl);
}

/**
 * @public Start before any account SHARE or runtime row lock. Acquire the session gate before keys.
 * With `projectIds`, hold shared coverage of only those projects instead of the whole account.
 */
export async function lockExecutionCredentialCoverage(
  tx: Tx,
  accountId: string,
  credentials: readonly { anchor: { accountId: string } }[],
  assertSessionGate: () => Promise<void>,
  projectIds?: readonly string[],
  options?: { batchSpawnCredentialLocks?: true },
) {
  if (credentials.some(({ anchor }) => anchor.accountId !== accountId))
    throw new CoverageChangedError();
  if (projectIds)
    return lockProjectCoverage(tx, accountId, projectIds, {
      ...options,
      sessionGate: assertSessionGate,
    });
  if (credentials.length)
    return lockRemoteCoverage(tx, accountId, { ...options, sessionGate: assertSessionGate });
  await assertSessionGate();
  return null;
}

/** @public After runtime admission and before synchronous send. Fetch never uses linked-user tokens. */
export async function assertExecutionCredentialFences(
  tx: Tx,
  credentials: readonly ExecutionFetchCredential[],
  options?: { useHeldNormalProject?: true },
) {
  for (const { anchor, witness, envelope, expiresAt } of credentials) {
    await validateGitCredentialEnvelope(tx, {
      accountId: anchor.accountId,
      repoUrl: witness.transportUrl,
      envelope,
    });
    const now = await finishRemoteFence(tx, anchor, undefined, "read", {
      ...branchIndependent,
      ...options,
    });
    if (expiresAt && expiresAt.getTime() <= now) throw new CoverageChangedError();
  }
}

interface VerifiedSetup {
  anchor: RemoteAnchor;
  kid: string;
  deadline: number;
  started: number;
  repoId: string;
  defaultBranch: string;
  observation: RepositoryObservation;
  appGeneration: string | null;
}
const proofs = new WeakMap<object, VerifiedSetup>();
export const SETUP_PROOF_TTL_MS = 120_000;

// Only account PAT refresh publishes membership changes for readiness and later issuance.
function checkPatMembership(anchor: RemoteAnchor, observed: string | null) {
  if (
    anchor.kind === "pat" &&
    anchor.provider === "gitlab" &&
    observed !== null &&
    narrowsPatMembership(anchor.patMembershipExpiresAt, observed)
  )
    throw new GitProviderError(
      "GitLab membership expires earlier than recorded. Refresh the account PAT before retrying setup.",
      null,
      "git_pat_refresh_required",
    );
}

function exactObservation(
  anchor: RemoteAnchor,
  observed: {
    gitProvider: RepositoryObservation["gitProvider"];
    repoUrl?: string;
    repoId?: string | null;
  },
): RepositoryObservation | null {
  if (
    !observed.repoUrl?.startsWith("https://") ||
    !observed.repoId ||
    !/^[1-9][0-9]{0,19}$/.test(observed.repoId)
  )
    return null;
  const route = repositoryCoordinates(anchor.repoUrl);
  const observation = {
    gitProvider: observed.gitProvider,
    repoUrl: observed.repoUrl,
    repoId: observed.repoId,
  };
  return matchesRepositoryRoute(route, observation) ? observation : null;
}

/** Advisory only: durable settlement still rereads and locks every affected route. */
async function hasContraryAttachedRemote(
  db: AppDb,
  accountId: string,
  observation: RepositoryObservation,
) {
  const { repoUrlKey } = repositoryCoordinates(observation.repoUrl);
  const candidates = await db
    .select({
      gitProvider: projectGitRemotes.gitProvider,
      repoUrl: projectGitRemotes.repoUrl,
      origin: projectGitRemotes.origin,
    })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.accountId, accountId),
        eq(projectGitRemotes.state, "attached"),
        eq(projectGitRemotes.gitProvider, observation.gitProvider),
        eq(projectGitRemotes.repoUrlKey, repoUrlKey),
        ne(projectGitRemotes.forgeRepoId, observation.repoId),
      ),
    );
  return candidates.some((remote) => matchesRepositoryRoute(remote, observation));
}

async function settleSetupObservation(
  db: AppDb,
  anchor: RemoteAnchor,
  credential: ResolvedGitCredential,
  observation: RepositoryObservation,
  appGeneration: string | null,
  deadline: number,
  started: number,
  nonWaiting?: true,
) {
  const { accountId, integrationId, installationId, kind, slot } = anchor;
  const lock = nonWaiting ? { noWait: true as const } : undefined;
  await db.transaction(async (tx) => {
    assertAccountNotDeleting(await lockAccountDeletionAuthority(tx, accountId, "share", lock));
    if (
      kind === "github_app" &&
      (await lockGithubAppCredentialGeneration(tx, lock)) !== appGeneration
    )
      throw new CoverageChangedError();
    const [key] = await tx
      .select({ id: accountKeys.id })
      .from(accountKeys)
      .where(
        and(
          eq(accountKeys.accountId, accountId),
          eq(accountKeys.id, credential.envelope.kid),
          sql`${accountKeys.status} IN ('active', 'retiring') AND ${accountKeys.retireRequestedAt} IS NULL`,
        ),
      )
      .for("share", lock);
    if (!key) throw new CoverageChangedError();
    const [integration] = await tx
      .select({ externalId: accountIntegrations.externalId })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, integrationId),
          eq(accountIntegrations.accountId, accountId),
          eq(accountIntegrations.provider, kind === "pat" ? "git_pat" : kind),
        ),
      )
      .for("share", lock);
    if (!integration || (kind === "github_app" && integration.externalId !== installationId))
      throw new CoverageChangedError();
    if (slot) {
      const expectedName = kind === "pat" ? SECRET_NAMES.gitPatToken : SECRET_NAMES.gitlabBotToken;
      const envelope = credential.envelope;
      const [stored] = await tx
        .select({ id: secrets.id })
        .from(secrets)
        .where(
          and(
            eq(secrets.id, slot.secretId),
            eq(secrets.accountId, accountId),
            eq(secrets.scope, "account"),
            eq(secrets.scopeId, integrationId),
            eq(secrets.name, expectedName),
            eq(secrets.kid, slot.kid),
            eq(secrets.ciphertext, `${envelope.enc}.${envelope.ct}`),
            eq(secrets.bindPurpose, envelope.bind.purpose),
            eq(secrets.bindTarget, envelope.bind.target),
            eq(secrets.bindLabel, envelope.bind.label),
            sql`to_char(${secrets.updatedAt} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${slot.updatedAt}`,
          ),
        )
        .for("share", lock);
      if (!stored || envelope.kid !== slot.kid) throw new CoverageChangedError();
    } else if (kind !== "github_app") {
      throw new CoverageChangedError();
    }
    await recordRepositoryObservationsInTransaction(
      tx,
      accountId,
      [observation],
      async (locked) => {
        if (
          (await wallClockMs(locked)) >= deadline ||
          performance.now() - started >= SETUP_PROOF_TTL_MS
        )
          throw new CoverageChangedError();
      },
      lock,
    );
  });
}

async function wallClockMs(tx: Tx) {
  const { rows } = await tx.execute<{ nowMs: number }>(
    sql`SELECT (extract(epoch from clock_timestamp()) * 1000)::float8 AS "nowMs"`,
  );
  return rows[0]?.nowMs ?? Infinity;
}

type AdmitRemoteSetup = (
  tx: Tx,
  winner: Pick<RemoteAnchor, "kind" | "integrationId">,
) => Promise<void>;

async function prepareRemoteProbe(
  db: AppDb,
  request: SetupRequest,
  options: {
    history?: Omit<HistoricalRead, "appGeneration">;
    recovery?: RemoteRef & { forgeRepoId: string };
    admit?: AdmitRemoteSetup;
    setupActor?: SetupActor;
  } = {},
) {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const started = performance.now();
  const { recovery } = options;
  const { anchor, nowMs } = await requireRemoteSelection(
    db,
    recovery ?? request,
    recovery ? "recovery" : "automation",
  );
  if (
    recovery &&
    (anchor.forgeRepoId !== recovery.forgeRepoId || anchor.repoUrl !== request.repoUrl)
  )
    throw new CoverageChangedError();
  const appGeneration =
    anchor.kind === "github_app" ? await readGithubAppCredentialGeneration(db) : null;
  const observationDeadline = nowMs + SETUP_PROOF_TTL_MS;
  let deadline = observationDeadline;
  let credentialUsed: ResolvedGitCredential | undefined;
  const historicalRead = options.history && { ...options.history, appGeneration };
  const historicalRepoId = historicalRead?.frozen.repoId;
  const runtime = provider(
    db,
    anchor,
    (credential) => {
      credentialUsed = credential;
      if (credential.expiresAt) deadline = Math.min(deadline, credential.expiresAt.getTime());
    },
    {
      kind: "setup",
      actor:
        options.setupActor?.recovery && appGeneration
          ? { ...options.setupActor, recovery: { ...options.setupActor.recovery, appGeneration } }
          : options.setupActor,
      historicalRead,
    },
  );
  const { admit } = options;
  if (admit) await db.transaction((tx) => admit(tx, anchor));
  const settle = async (observation: RepositoryObservation | null) => {
    if (!observation) return;
    const credential = credentialUsed;
    if (!credential) throw new CoverageChangedError();
    const write = (nonWaiting?: true) =>
      settleSetupObservation(
        db,
        anchor,
        credential,
        observation,
        appGeneration,
        observationDeadline,
        started,
        nonWaiting,
      );

    if (
      historicalRepoId === undefined ||
      observation.repoId !== historicalRepoId ||
      (await hasContraryAttachedRemote(db, anchor.accountId, observation))
    ) {
      await write();
      if (recovery && observation.repoId !== recovery.forgeRepoId) throw new ReplacementObserved();
      return;
    }
    try {
      await write(true);
    } catch (error) {
      // A newly visible contrary pin still needs durable settlement. Ordinary
      // link contention must only suppress the link, never wait on row locks.
      if (
        describeDbError(error)?.code !== "55P03" ||
        !(await hasContraryAttachedRemote(db, anchor.accountId, observation))
      )
        throw error;
      await write();
    }
  };

  // A group grant can authorize the exact verification without naming a
  // repository ID. Existing-remote callers can supply their immutable pin
  // without trusting branch metadata or changing the selected credential.
  const expectedRepoId = anchor.forgeRepoId ?? historicalRepoId;
  let metadata: Awaited<ReturnType<RuntimeGitProvider["probeRepositoryIdentity"]>> | undefined;
  let metadataError: Error | undefined;
  try {
    metadata = await runtime.probeRepositoryIdentity();
  } catch (error) {
    if (historicalRead && error instanceof UnsentDispatchContentionError) throw error;
    // When the admitted credential is already pinned, a failed branch probe
    // must not suppress a separately authenticated exact repository fact.
    if (anchor.kind === "github_app" || !expectedRepoId) throw error;
    metadataError = error instanceof Error ? error : new ProjectRepositoryMismatchError();
  }
  let observation: RepositoryObservation | null;
  if (anchor.kind === "github_app") {
    observation = metadata
      ? (("denied" in metadata
          ? metadata.repositoryObservation &&
            exactObservation(anchor, metadata.repositoryObservation)
          : exactObservation(anchor, metadata)) ?? null)
      : null;
    await settle(observation);
  } else {
    const expected =
      expectedRepoId ?? (metadata && !("denied" in metadata) ? metadata.repoId : null);
    if (!expected || !/^[1-9][0-9]{0,19}$/.test(expected))
      throw new ProjectRepositoryMismatchError();
    if (admit) await db.transaction((tx) => admit(tx, anchor));
    const proof = await runtime.verifyGitPatRepository(expected);
    if ("denied" in proof) {
      if (proof.repositoryObservation)
        await settle(exactObservation(anchor, proof.repositoryObservation));
      if (proof.denied === "membership_expired" && proof.repoId === expected)
        checkPatMembership(anchor, proof.membershipExpiresAt);
      throw new CoverageChangedError();
    }
    observation = exactObservation(anchor, proof);
    await settle(observation);
    if (
      !observation ||
      proof.repoId !== expected ||
      (anchor.grant &&
        (proof.owner.userId !== anchor.grant.userId ||
          proof.membershipExpiresAt !== anchor.grant.expiry))
    )
      throw new CoverageChangedError();
    checkPatMembership(anchor, proof.membershipExpiresAt);
    for (const limit of [proof.expiresAt, proof.membershipExpiresAt])
      if (limit) deadline = Math.min(deadline, Date.parse(limit));
  }
  if (metadataError !== undefined) throw metadataError;
  if (!metadata || "denied" in metadata || !observation || !credentialUsed)
    throw new ProjectRepositoryMismatchError();
  const { repoId, gitProvider, defaultBranch } = metadata;
  const branch = normalizeBranchName(defaultBranch);
  if (
    observation.repoId !== repoId ||
    gitProvider !== observation.gitProvider ||
    (anchor.forgeRepoId !== null && anchor.forgeRepoId !== repoId) ||
    !branch.ok ||
    branch.value !== defaultBranch
  )
    throw new ProjectRepositoryMismatchError();
  const result = Object.freeze({
    repoUrl: anchor.repoUrl,
    gitProvider,
    forgeRepoId: observation.repoId,
    defaultBranch,
  });
  proofs.set(result, {
    anchor,
    kid: credentialUsed.envelope.kid,
    deadline,
    started,
    repoId: observation.repoId,
    defaultBranch,
    observation,
    appGeneration,
  });
  return result;
}

/** @public Server-owned handle; never reconstruct verification from browser fields. */
export async function probeRemote(
  db: AppDb,
  request: SetupRequest,
  admit?: AdmitRemoteSetup,
  setupActor?: SetupActor,
) {
  const result = await prepareRemoteProbe(db, request, { admit, setupActor });
  const proof = proofs.get(result);
  if (!proof) throw new CoverageChangedError();
  await db.transaction((tx) =>
    confirmRemoteProbe(tx, request, result, admit ? () => admit(tx, proof.anchor) : undefined),
  );
  return result;
}

/** @public Call first in READ COMMITTED create/attach; persist only the returned coordinates in that transaction. */
export async function confirmRemoteProbe(
  tx: Tx,
  request: SetupRequest,
  handle: Awaited<ReturnType<typeof probeRemote>>,
  lockMember?: () => Promise<void>,
  options: { nonWaiting?: true } = {},
) {
  const proof = proofs.get(handle);
  if (!proof) throw new CoverageChangedError();
  const { anchor, kid, deadline, repoId, defaultBranch } = proof;
  const repo = repositoryCoordinates(request.repoUrl);
  if (
    request.accountId !== anchor.accountId ||
    request.projectId !== anchor.projectId ||
    repo.repoUrl !== anchor.repoUrl
  )
    throw new CoverageChangedError();
  const locks = { noWait: options.nonWaiting };
  // Match observation writers: account, setup actor, App generation,
  // integration/keys, then project and remote.
  await lockRemoteCoverage(tx, anchor.accountId, {
    sessionGate: async () => {
      await lockMember?.();
      if (
        anchor.kind === "github_app" &&
        (await lockGithubAppCredentialGeneration(tx, locks)) !== proof.appGeneration
      )
        throw new CoverageChangedError();
    },
    nonWaiting: options.nonWaiting,
  });
  const [key] = await tx
    .select({ status: accountKeys.status, retire: accountKeys.retireRequestedAt })
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, anchor.accountId), eq(accountKeys.id, kid)));
  if (
    !key ||
    key.status === "retired" ||
    key.retire ||
    (await finishRemoteFence(
      tx,
      anchor,
      anchor.remoteId ? undefined : repoId,
      options.nonWaiting ? "read" : "attach",
    )) >= deadline ||
    performance.now() - proof.started >= SETUP_PROOF_TTL_MS
  )
    throw new CoverageChangedError();
  return { ...repo, defaultBranch, forgeRepoId: repoId };
}

type RecoveryRequest = RemoteRef & { actorUserId: string; recoveryVersion: string };
class ReplacementObserved extends Error {}

async function recoveryScope(db: AppDb, ref: RecoveryRequest) {
  const [scope] = await db
    .select({ remote: projectGitRemotes, memberId: members.id, role: members.role })
    .from(projectGitRemotes)
    .innerJoin(accounts, eq(accounts.id, projectGitRemotes.accountId))
    .innerJoin(
      projects,
      and(eq(projects.id, projectGitRemotes.projectId), eq(projects.accountId, accounts.id)),
    )
    .innerJoin(
      members,
      and(eq(members.organizationId, accounts.id), eq(members.userId, ref.actorUserId)),
    )
    .where(
      and(
        eq(accounts.id, ref.accountId),
        isNull(accounts.deletionStartedAt),
        eq(projects.id, ref.projectId),
        isNull(projects.canvasDeletionStartedAt),
        eq(projectGitRemotes.id, ref.remoteId),
        eq(projectGitRemotes.state, "attached"),
      ),
    );
  return scope && canRecover(scope.role) ? scope : null;
}

/** Never expose the provider response or distinguish inaccessible owners from missing routes. */
export async function recoverRemoteRepository(db: AppDb, ref: RecoveryRequest) {
  const scope = await recoveryScope(db, ref);
  if (!scope) return "denied";
  if (recoveryVersion(scope.remote) !== ref.recoveryVersion) return "stale";
  try {
    await reverify(db, ref, scope);
    return "verified";
  } catch (error) {
    const current = await recoveryScope(db, ref);
    if (!current || current.memberId !== scope.memberId) return "denied";
    // A replacement attested by this attempt itself advances the marker.
    if (
      !(error instanceof ReplacementObserved) &&
      recoveryVersion(current.remote) !== ref.recoveryVersion
    )
      return "stale";
    return "unresolved";
  }
}

async function reverify(
  db: AppDb,
  ref: RecoveryRequest,
  { remote: start, memberId }: NonNullable<Awaited<ReturnType<typeof recoveryScope>>>,
) {
  const { accountId, projectId, remoteId, actorUserId } = ref;
  const setupActor = { userId: actorUserId, recovery: { memberId, version: ref.recoveryVersion } };
  const ownership = and(
    eq(projectGitRemotes.id, remoteId),
    eq(projectGitRemotes.accountId, accountId),
    eq(projectGitRemotes.projectId, projectId),
    eq(projectGitRemotes.state, "attached"),
  );
  if (!start.forgeRepoId || !start.repositoryConflictRevision) throw new CoverageChangedError();
  const revision = start.repositoryConflictRevision;
  const request = { accountId, projectId, repoUrl: effectiveGitRepoUrl(start.repoUrl) };
  const handle = await prepareRemoteProbe(db, request, {
    recovery: { accountId, projectId, remoteId, forgeRepoId: start.forgeRepoId },
    setupActor,
  });
  const proof = proofs.get(handle);
  if (
    !proof ||
    proof.repoId !== start.forgeRepoId ||
    !matchesRepositoryRoute(start, proof.observation)
  )
    throw new CoverageChangedError();

  await db.transaction(async (tx) => {
    await confirmRemoteProbe(
      tx,
      request,
      handle,
      () => lockSetupDispatch(tx, accountId, setupActor),
      { nonWaiting: true },
    );
    const [remote] = await tx
      .select()
      .from(projectGitRemotes)
      .where(ownership)
      .for("no key update", { noWait: true });
    if (
      !remote ||
      recoveryVersion(remote) !== ref.recoveryVersion ||
      remote.forgeRepoId !== proof.repoId ||
      !matchesRepositoryRoute(remote, start) ||
      !matchesRepositoryRoute(remote, proof.observation) ||
      (await wallClockMs(tx)) >= proof.deadline
    )
      throw new CoverageChangedError();
    await tx
      .update(projectGitRemotes)
      .set({ repositoryConflictRevision: null })
      .where(and(ownership, eq(projectGitRemotes.repositoryConflictRevision, revision)));
    await repairRepositoryRollovers(db, tx, { remoteId });
  });
}

/** Caller has already authorized reading the historical owner's task/artifact. */
export async function currentHistoricalRepositorySource(
  db: AppDb,
  target: {
    accountId: string;
    projectId: string;
    taskId: string;
    userId: string;
    membershipId: string;
  },
  frozen: RepositoryObservation,
  admitCommit?: (tx: Tx) => Promise<boolean>,
): Promise<RepositoryObservation | null> {
  try {
    const remote = await readTaskPinnedRepository(db, target);
    if (
      remote?.repositoryConflictRevision !== null ||
      remote.forgeRepoId !== frozen.repoId ||
      !matchesRepositoryRoute(remote, frozen)
    )
      return null;
    const request = {
      accountId: target.accountId,
      projectId: target.projectId,
      repoUrl: remote.repoUrl,
    };
    const history = {
      taskId: target.taskId,
      userId: target.userId,
      membershipId: target.membershipId,
      remoteId: remote.id,
      frozen,
    };
    const handle = await prepareRemoteProbe(db, request, { history });
    const proof = proofs.get(handle);
    if (!proof) return null;
    return await withDbRetry(
      () =>
        db.transaction(async (tx) => {
          // Admit the displayed commit while the reader, pin and winning grant are
          // still fenced. All provider I/O finishes before this transaction.
          await confirmRemoteProbe(
            tx,
            request,
            handle,
            admitCommit
              ? () =>
                  lockHistoricalRead(tx, proof.anchor, {
                    ...history,
                    appGeneration: proof.appGeneration,
                  })
              : undefined,
            { nonWaiting: true },
          );
          const current = await readTaskPinnedRepository(tx, target, { lock: "nowait" });
          if (
            current?.id !== remote.id ||
            (admitCommit && !(await admitCommit(tx))) ||
            (await wallClockMs(tx)) >= proof.deadline ||
            performance.now() - proof.started >= SETUP_PROOF_TTL_MS
          )
            return null;
          return historicalRepositoryCoordinates(current, frozen, proof.observation);
        }),
      { extraRetryableCodes: new Set(["55P03"]) },
    );
  } catch {
    // Refusal, unavailable proof and contention all leave history intact.
    return null;
  }
}
