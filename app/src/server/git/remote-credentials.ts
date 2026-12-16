import {
  executionFetchCredentialWitnessSchema,
  type ExecutionFetchCredentialWitness,
} from "./remote-credential-contract";
export type { ExecutionFetchCredentialWitness } from "./remote-credential-contract";
import { createHash } from "node:crypto";
import type { BaseBranchProvisionPayload } from "@/lib/task-state/first-start-provision";
import { and, eq } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { accountKeys } from "@/server/db/schema";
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
import { resolveLinkedUserPushCredential } from "./linked-user";
import { narrowsPatMembership } from "./pat-verification";
import { RuntimeGitProvider } from "./provider";
import {
  currentRemoteSelection,
  finishRemoteFence,
  lockRemoteCoverage,
  requireRemoteSelection,
  type RemoteAnchor,
  type RemoteRef,
  type RemoteSelection,
  type SetupRequest,
} from "./remote-connection";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import type { PinnedExecutionRepository } from "./task-repository";
import type { SetupActor } from "./setup-actor";
import { assertUserCredentialFence } from "./user-credential-fence";

import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  remoteHookCredentialWitnessSchema,
  remoteHookTargetSchema,
  type PreparedRemoteHookAdmin,
  type RemoteHookCredentialWitness,
} from "./remote-hook-contracts";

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

async function issue(
  db: AppDb,
  anchor: RemoteAnchor,
  input: GitCredentialIssueInput,
  options?: { branchIndependent?: true },
): Promise<ResolvedGitCredential> {
  const { candidate, envelope } = await currentRemoteSelection(db, anchor, options);
  if (input.fresh && anchor.kind !== "github_app") throw new CoverageChangedError();
  if (candidate?.kind === "github_app") {
    const credential = await coverageSource(candidate.kind).issueCredential(db, candidate, {
      ...input,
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

// The provider closes over the original authority; a retry cannot switch to a new winner.
function provider(
  db: AppDb,
  anchor: RemoteAnchor,
  onUsed?: (credential: ResolvedGitCredential) => void,
  options?:
    | { kind: "execution"; taskId?: string; recipe?: BaseBranchProvisionPayload }
    | { kind: "setup"; actor?: SetupActor },
) {
  const selected = options?.kind === "execution" ? options : undefined;
  return new RuntimeGitProvider(
    db,
    {
      remote: anchor,
      setupActor: options?.kind === "setup" ? options.actor : undefined,
      taskId: selected?.taskId,
      ...(selected?.recipe && selected.taskId
        ? { baseProvision: { taskId: selected.taskId, recipe: selected.recipe } }
        : {}),
      accountId: anchor.accountId,
      projectId: anchor.projectId ?? undefined,
      provider: anchor.provider,
      repoUrl: anchor.repoUrl,
      forgeRepoId: anchor.forgeRepoId,
      resolve: (op, operation, fresh) =>
        operation === "probe" && anchor.kind === "github_app"
          ? issue(db, anchor, { op: "push", operation: "push", actor: null, fresh: true })
          : issue(
              db,
              anchor,
              { op, operation, fresh, actor: null },
              selected ? { branchIndependent: true } : undefined,
            ),
      onCredentialUsed: (_, credential) => onUsed?.(credential),
    },
    { readOnly: !selected?.recipe },
  );
}

/** @public Only repository-bound reads are admitted, including on relay. An expected anchor prevents reselection. */
export async function createRemoteProvider(
  db: AppDb,
  ref: RemoteRef,
  expectedAnchor?: RemoteAnchor,
): Promise<
  Pick<
    RuntimeGitProvider,
    | "getPullRequestStatus"
    | "findPullRequests"
    | "checkUserPushAccess"
    | "checkBranch"
    | "listFiles"
    | "branchRules"
    | "repository"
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
    await currentRemoteSelection(db, expectedAnchor);
    return provider(db, expectedAnchor);
  }
  const { anchor } = await requireRemoteSelection(db, ref);
  return provider(db, anchor);
}

export interface SelectedBranchProvider {
  anchor: RemoteAnchor;
  provider: Pick<RuntimeGitProvider, "branchRules" | "checkBranch" | "pushBranch">;
}

/** Exact selected remote only. Mutation remains guarded by its recipe and live effect lease. */
export async function createSelectedBranchProvider(
  db: AppDb,
  selected: PinnedExecutionRepository,
  recipe?: BaseBranchProvisionPayload,
): Promise<SelectedBranchProvider> {
  const { anchor } = await requireRemoteSelection(db, selected.ref);
  if (
    anchor.repoUrl !== selected.savedUrl ||
    anchor.provider !== selected.verifiedOwner.provider ||
    anchor.forgeRepoId !== selected.verifiedOwner.repositoryId
  )
    throw new CoverageChangedError();
  return {
    anchor,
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
  return { anchor, operation, credential: await issue(db, anchor, { op: operation, actor }) };
}

/** @public Only renewable installation credentials can retry a refusal. */
export async function renewRemoteCredential(
  db: AppDb,
  prepared: PreparedCredential,
): Promise<PreparedCredential> {
  const { anchor, operation, credential } = prepared;
  if (credential.principal !== "github_app" || anchor.kind !== "github_app")
    throw new CoverageChangedError();
  const renewed = await issue(db, anchor, { op: operation, fresh: true, actor: null });
  await currentRemoteSelection(db, anchor);
  return { anchor, operation, credential: renewed };
}

/** @public First lock in a caller-owned transaction. Retain the grant behind a linked permission check. */
export async function assertRemoteCredential(tx: Tx, { anchor, credential }: PreparedCredential) {
  await lockRemoteCoverage(tx, anchor.accountId);
  await assertUserCredentialFence(tx, credential.principal, credential.userFence);
  await validateGitCredentialEnvelope(tx, {
    accountId: anchor.accountId,
    repoUrl: anchor.repoUrl,
    envelope: credential.envelope,
  });
  const now = await finishRemoteFence(tx, anchor);
  if (credential.expiresAt && credential.expiresAt.getTime() <= now)
    throw new CoverageChangedError();
}

const branchIndependent = { branchIndependent: true } as const;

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

/** @public Start before any account SHARE or runtime row lock. Acquire the session gate before keys. */
export async function lockExecutionCredentialCoverage(
  tx: Tx,
  accountId: string,
  credentials: readonly { anchor: { accountId: string } }[],
  assertSessionGate: () => Promise<void>,
) {
  if (credentials.some(({ anchor }) => anchor.accountId !== accountId))
    throw new CoverageChangedError();
  if (credentials.length) await lockRemoteCoverage(tx, accountId, assertSessionGate);
  else await assertSessionGate();
}

/** @public After runtime admission and before synchronous send. Fetch never uses linked-user tokens. */
export async function assertExecutionCredentialFences(
  tx: Tx,
  credentials: readonly ExecutionFetchCredential[],
) {
  for (const { anchor, witness, envelope, expiresAt } of credentials) {
    await validateGitCredentialEnvelope(tx, {
      accountId: anchor.accountId,
      repoUrl: witness.transportUrl,
      envelope,
    });
    const now = await finishRemoteFence(tx, anchor, undefined, "read", branchIndependent);
    if (expiresAt && expiresAt.getTime() <= now) throw new CoverageChangedError();
  }
}

interface VerifiedSetup {
  anchor: RemoteAnchor;
  kid: string;
  deadline: number;
  repoId: string;
  defaultBranch: string;
}
const proofs = new WeakMap<object, VerifiedSetup>();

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

/** @public Server-owned handle; never reconstruct verification from browser fields. */
export async function probeRemote(
  db: AppDb,
  request: SetupRequest,
  admit?: (tx: Tx, winner: Pick<RemoteAnchor, "kind" | "integrationId">) => Promise<void>,
  setupActor?: SetupActor,
) {
  const { anchor, nowMs } = await requireRemoteSelection(db, request);
  let deadline = nowMs + 120_000;
  let kid = "";
  const runtime = provider(
    db,
    anchor,
    (credential) => {
      kid = credential.envelope.kid;
      if (credential.expiresAt) deadline = Math.min(deadline, credential.expiresAt.getTime());
    },
    { kind: "setup", actor: setupActor },
  );
  if (admit) await db.transaction((tx) => admit(tx, anchor));
  const { repoId, gitProvider, defaultBranch } = await runtime.probe();
  const branch = normalizeBranchName(defaultBranch);
  if (
    !repoId ||
    !/^[1-9][0-9]{0,19}$/.test(repoId) ||
    gitProvider !== anchor.provider ||
    (anchor.forgeRepoId !== null && anchor.forgeRepoId !== repoId) ||
    !branch.ok ||
    branch.value !== defaultBranch
  )
    throw new ProjectRepositoryMismatchError();
  if (anchor.kind !== "github_app") {
    if (admit) await db.transaction((tx) => admit(tx, anchor));
    const proof = await runtime.verifyGitPatRepository(repoId);
    if ("denied" in proof) {
      if (proof.denied === "membership_expired" && proof.repoId === repoId)
        checkPatMembership(anchor, proof.membershipExpiresAt);
      throw new CoverageChangedError();
    }
    if (
      proof.gitProvider !== gitProvider ||
      proof.repoId !== repoId ||
      repositoryCoordinates(proof.repoUrl).origin !==
        repositoryCoordinates(anchor.repoUrl).origin ||
      !sameRepositoryUrl(proof.repoUrl, anchor.repoUrl, gitProvider) ||
      (anchor.grant &&
        (proof.owner.userId !== anchor.grant.userId ||
          proof.membershipExpiresAt !== anchor.grant.expiry))
    )
      throw new CoverageChangedError();
    checkPatMembership(anchor, proof.membershipExpiresAt);
    for (const limit of [proof.expiresAt, proof.membershipExpiresAt])
      if (limit) deadline = Math.min(deadline, Date.parse(limit));
  }
  const result = Object.freeze({
    repoUrl: anchor.repoUrl,
    gitProvider,
    forgeRepoId: repoId,
    defaultBranch,
  });
  proofs.set(result, { anchor, kid, deadline, repoId, defaultBranch });
  await db.transaction((tx) =>
    confirmRemoteProbe(tx, request, result, admit ? () => admit(tx, anchor) : undefined),
  );
  return result;
}

/** @public Call first in READ COMMITTED create/attach; persist only the returned coordinates in that transaction. */
export async function confirmRemoteProbe(
  tx: Tx,
  request: SetupRequest,
  handle: Awaited<ReturnType<typeof probeRemote>>,
  lockMember?: () => Promise<void>,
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
  await lockRemoteCoverage(tx, anchor.accountId, lockMember);
  const [key] = await tx
    .select({ status: accountKeys.status, retire: accountKeys.retireRequestedAt })
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, anchor.accountId), eq(accountKeys.id, kid)));
  if (
    !key ||
    key.status === "retired" ||
    key.retire ||
    (await finishRemoteFence(tx, anchor, repoId, "attach")) >= deadline
  )
    throw new CoverageChangedError();
  return { ...repo, defaultBranch, forgeRepoId: repoId };
}
