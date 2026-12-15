import type { SetupActor } from "./setup-actor";
import { and, eq } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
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
import type { ForgeOperationOptions } from "./provider-types";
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
import { repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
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
): Promise<ResolvedGitCredential> {
  const { candidate, envelope } = await currentRemoteSelection(db, anchor);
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
  setupActor?: SetupActor,
  options?: Pick<ForgeOperationOptions, "deadlineAt" | "signal">,
) {
  return new RuntimeGitProvider(
    db,
    {
      remote: anchor,
      setupActor,
      accountId: anchor.accountId,
      projectId: anchor.projectId ?? undefined,
      provider: anchor.provider,
      repoUrl: anchor.repoUrl,
      forgeRepoId: anchor.forgeRepoId,
      resolve: (op, operation, fresh) =>
        operation === "probe" && anchor.kind === "github_app"
          ? issue(db, anchor, { op: "push", operation: "push", actor: null, fresh: true })
          : issue(db, anchor, { op, operation, fresh, actor: null }),
      onCredentialUsed: (_, credential) => onUsed?.(credential),
    },
    { ...options, readOnly: true },
  );
}

/** @public Only repository-bound reads are admitted, including on relay. An expected anchor prevents reselection. */
export async function createRemoteProvider(
  db: AppDb,
  ref: RemoteRef,
  expectedAnchor?: RemoteAnchor,
  options?: Pick<ForgeOperationOptions, "deadlineAt" | "signal">,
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
    await currentRemoteSelection(db, expectedAnchor);
    return provider(db, expectedAnchor, undefined, undefined, options);
  }
  const { anchor } = await requireRemoteSelection(db, ref);
  return provider(db, anchor, undefined, undefined, options);
}

/** @public Returns a transient repository-scoped branch observation. */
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
    setupActor,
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
