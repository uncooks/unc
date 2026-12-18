import type { DispatchPolicy } from "@/server/runtime/dispatch-policy";
import { repositoryFactsSelection, projectHasRepositoryRows } from "./task-repository";
import { withReadConnection } from "@/server/db/read-connection";
import { resolveLinkedUserPushCredential } from "./linked-user";
import { and, eq, sql } from "drizzle-orm";
import { gitTransportTokenBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import { accountKeys, projects, secrets } from "@/server/db/schema";
import {
  connectionProblemText,
  NO_CREDENTIAL_MESSAGE,
  NO_CREDENTIAL_PROBLEM,
  type GitCredentialPrincipal,
  type CoverageFence,
  type UserCredentialFence,
} from "@/lib/connection-label";
import {
  hasRepo,
  requireRepo,
  projectRepoSelection,
  RepoNotReadyError,
  RepoRequiredError,
} from "@/server/engine/repo";
import {
  candidateFence,
  coverageSource,
  loadConnectionInputs,
  resolveProjectConnections,
  resolveTargetConnection,
  type CoverageCandidate,
} from "@/server/git/connection";
import {
  CredentialKeyRetiredError,
  GitProviderError,
  ProjectRepositoryMismatchError,
  RepositoryIdLookupUnavailableError,
  WebhookAdminUnavailableError,
} from "@/server/git/errors";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { assertGitTransportProvider, effectiveGitRepoUrl } from "./repo-url";
import {
  canonicalVerifiedForgeOrigin,
  type VerifiedRepositoryOwner,
} from "./verified-repository-owner";
import { forgeWireIdSchema } from "./forge-schemas";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export type GitCredentialOp =
  | "fetch"
  | "push"
  | "provider_read"
  | "provider_write"
  | "webhook_admin";
export type GitCredentialOperation =
  | import("@/server/runtime/protocol").ProviderOperationType
  | "fetch"
  | "push";
export interface GitCredentialIssueInput {
  mintFence?: import("@/server/network/public-fetch").SendFence;
  targetKind?: "issue" | "pr";
  op: GitCredentialOp;
  actor: GitActor;
  operation?: GitCredentialOperation;
  fresh?: boolean;
  rejectedUserCredential?: UserCredentialFence;
  requirePush?: boolean;
}
export type GitActor = { userId: string } | null;
export type { GitCredentialPrincipal } from "@/lib/connection-label";
export type GitAuthScheme = "github_token" | "gitlab_private_token" | "gitlab_oauth";
export type GitCredentialAuthority =
  | Readonly<{ kind: "app"; integrationId: string; coverageFence: CoverageFence }>
  | Readonly<{
      kind: "bot";
      integrationId: string;
      coverageFence: CoverageFence;
      secretId: string;
      secretUpdatedAt: string;
    }>
  | Readonly<{ kind: "pat"; secretId: string; secretUpdatedAt: string }>;

export interface ResolvedGitCredential {
  envelope: SealedEnvelope;
  authScheme: GitAuthScheme;
  principal: GitCredentialPrincipal;
  expiresAt: Date | null;
  /** Coverage revisions for integration credentials; null for user tokens and PATs. */
  coverageFence: CoverageFence | null;
  /** Stored selection identity; ad-hoc snapshot credentials have no stored authority. */
  authority: GitCredentialAuthority | null;
  userFence?: UserCredentialFence | null;
}
export interface GitCredentialRequest extends GitCredentialIssueInput {
  projectId: string;
}
/**
 * A repository that is not (or not yet) the stored project repository. With an
 * envelope the snapshot uses that PAT. Without one it uses the coverage
 * candidate the readiness policy selects for the snapshot target.
 */
export interface GitCredentialSnapshot extends GitCredentialIssueInput {
  accountId: string;
  provider: "github" | "gitlab";
  repoUrl: string;
  envelope?: SealedEnvelope;
  projectId?: string | null;
  forgeRepoId?: string | null;
  /** An explicit validation selection to retain when reissuing. */
  selectedIntegrationId?: string;
}

type CredentialResolver = (
  db: AppDbOrTx,
  request: GitCredentialRequest | GitCredentialSnapshot,
) => Promise<ResolvedGitCredential | null>;
let resolverForTests: CredentialResolver | null = null;

export function setGitCredentialResolverForTests(resolver: CredentialResolver | null): void {
  if (process.env.NODE_ENV !== "test")
    throw new Error("Git credential resolver override is test-only");
  resolverForTests = resolver;
}

/** The selected envelope is not bound to the command's account or repository. */
export class PushCredentialMismatchError extends GitProviderError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, null, "invalid", options);
    this.name = "PushCredentialMismatchError";
  }
}

/** Validate each resolved envelope against the command's account and frozen repository. */
export async function validateGitCredentialEnvelope(
  db: AppDbOrTx,
  input: { accountId: string; repoUrl: string; envelope: SealedEnvelope; pushPreparation?: true },
): Promise<void> {
  const [key] = await db
    .select({
      id: accountKeys.id,
      status: accountKeys.status,
      retireRequestedAt: sql<string | null>`to_jsonb(${accountKeys})->>'retire_requested_at'`,
    })
    .from(accountKeys)
    .where(and(eq(accountKeys.id, input.envelope.kid), eq(accountKeys.accountId, input.accountId)))
    .limit(1);
  if (!key) {
    const message = "Git secret key does not belong to the account";
    if (input.pushPreparation) throw new PushCredentialMismatchError(message);
    throw new GitProviderError(message);
  }
  if (key.status === "retired" || key.retireRequestedAt) throw new CredentialKeyRetiredError();
  const binding = gitTransportTokenBinding(input.repoUrl);
  try {
    if (
      input.envelope.bind.purpose === "git-token" &&
      input.envelope.bind.target.startsWith("http://")
    )
      throw new GitProviderError("Re-enter the repository token to bind it to its HTTPS endpoint");
    requireSecretBinding(input.envelope, binding);
  } catch (error) {
    if (!input.pushPreparation) throw error;
    throw new PushCredentialMismatchError(
      error instanceof Error ? error.message : "Git secret repository binding mismatch",
      { cause: error },
    );
  }
}

/**
 * Verify the pinned identity at the actual transport route using the already
 * selected credential. This is not a discovery/repair API. Runtime Git must
 * recheck the same route after waits, immediately before network access.
 */
export async function verifyGitTransportOwner(
  db: AppDbOrTx,
  input: {
    accountId: string;
    provider: "github" | "gitlab";
    repoUrl: string;
    forgeRepoId: string | null;
    credential: ResolvedGitCredential;
    taskId?: string;
    probeOwner?: DispatchPolicy;
  },
): Promise<VerifiedRepositoryOwner> {
  const repositoryId = forgeWireIdSchema.safeParse(input.forgeRepoId);
  if (!repositoryId.success) throw new RepositoryIdLookupUnavailableError();
  const repoUrl = effectiveGitRepoUrl(input.repoUrl);
  assertGitTransportProvider(repoUrl, input.provider);
  const forgeOrigin = canonicalVerifiedForgeOrigin(repoUrl, input.provider);
  if (!forgeOrigin) throw new RepositoryIdLookupUnavailableError();
  const { RuntimeGitProvider } = await import("./provider");
  const proof = await new RuntimeGitProvider(
    db,
    {
      accountId: input.accountId,
      provider: input.provider,
      repoUrl,
      forgeRepoId: repositoryId.data,
      taskId: input.taskId,
      probeOwner: input.probeOwner,
      // Never resolve a replacement source during a proof attempt.
      resolve: () => Promise.resolve(input.credential),
    },
    { readOnly: true },
  ).probe();
  if (proof.gitProvider !== input.provider || proof.repoId !== repositoryId.data)
    throw new ProjectRepositoryMismatchError();
  return {
    provider: input.provider,
    forgeOrigin,
    repositoryId: repositoryId.data,
  };
}

function pat(
  envelope: SealedEnvelope,
  provider: "github" | "gitlab",
  authority: GitCredentialAuthority | null = null,
): ResolvedGitCredential {
  return {
    envelope,
    authScheme: provider === "github" ? "github_token" : "gitlab_private_token",
    principal: "pat",
    expiresAt: null,
    coverageFence: null,
    authority,
  };
}

/**
 * The stored project PAT only, ignoring coverage. Used where the caller asked
 * for the PAT itself (forced PAT validation, stored-PAT revalidation).
 */
export async function readProjectPat(
  db: AppDbOrTx,
  projectId: string,
  preparation?: Pick<typeof projects.$inferSelect, "id" | "gitProvider"> &
    ({ upgradeHeld: boolean } | Pick<typeof projects.$inferSelect, "gitUpgrade">),
): Promise<ResolvedGitCredential | null> {
  if (preparation && preparation.id !== projectId)
    throw new Error("PAT project preparation mismatch");
  const stored = await getEnvelopeWithIdentity(db, {
    scope: "project",
    scopeId: projectId,
    name: SECRET_NAMES.gitToken,
  });
  if (!stored) return null;
  const project =
    preparation ??
    (
      await db
        .select({
          gitProvider: projects.gitProvider,
          upgradeHeld: sql<boolean>`${projects.gitUpgrade} is not null`,
        })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
    )[0];
  if (
    !project?.gitProvider ||
    ("upgradeHeld" in project ? project.upgradeHeld : project.gitUpgrade)
  )
    throw new RepoRequiredError(projectId);
  return pat(stored.envelope, project.gitProvider, {
    kind: "pat",
    secretId: stored.secretId,
    secretUpdatedAt: stored.secretUpdatedAt,
  });
}

function credentialProjectSelection() {
  return {
    ...projectRepoSelection(),
    upgradeHeld: sql<boolean>`${projects.gitUpgrade} is not null`,
  };
}

async function issueSelected(
  db: AppDbOrTx,
  candidate: CoverageCandidate,
  input: GitCredentialIssueInput,
): Promise<ResolvedGitCredential> {
  const credential = await coverageSource(candidate.kind).issueCredential(db, candidate, input);
  return { ...credential, principal: candidate.kind, coverageFence: candidateFence(candidate) };
}

/**
 * Resolve one credential for one dispatch through the readiness policy: the
 * selected coverage candidate, else the project PAT. Returns null when nothing
 * is configured; throws `RepoNotReadyError` for any other blocking problem,
 * so a PAT never hides one. Only this module reads the project PAT.
 * Minted installation and user tokens must be reused across operations until they
 * have at most 15 minutes left. Resolution must not mint a token per operation.
 */
export async function resolveOptionalGitCredential(
  db: AppDbOrTx,
  input: GitCredentialRequest,
  refuseConvertedFetch?: () => never,
): Promise<ResolvedGitCredential | null> {
  if (resolverForTests) {
    if (refuseConvertedFetch && (await projectHasRepositoryRows(db, input.projectId)))
      refuseConvertedFetch();
    return resolverForTests(db, input);
  }
  if (input.op === "fetch") {
    const prepared = await withReadConnection(db, async (reader) => {
      const [project] = await reader
        .select({
          ...credentialProjectSelection(),
          ...(refuseConvertedFetch ? { hasRemotes: repositoryFactsSelection().hasRemotes } : {}),
        })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      if (refuseConvertedFetch && (project?.upgradeHeld || project?.hasRemotes))
        refuseConvertedFetch();
      if (project?.upgradeHeld) throw new RepoRequiredError(input.projectId);
      if (!project || !hasRepo(project))
        return { credential: await readProjectPat(reader, input.projectId, project) };
      const [connection] = await resolveProjectConnections(reader, [project]);
      if (!connection)
        return { credential: await readProjectPat(reader, input.projectId, project) };
      if (!connection.ready) {
        if (connection.problems.every((problem) => problem.code === NO_CREDENTIAL_PROBLEM))
          return { credential: null };
        throw new RepoNotReadyError(project.slug, connection.problems);
      }
      if (connection.candidate) return { candidate: connection.candidate };
      return { credential: await readProjectPat(reader, input.projectId, project) };
    });
    // Token issuance may perform provider I/O or writes; the advisory checkout ends first.
    return prepared.candidate ? issueSelected(db, prepared.candidate, input) : prepared.credential;
  }
  const [project] = await db
    .select(credentialProjectSelection())
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (project?.upgradeHeld) throw new RepoRequiredError(input.projectId);
  // Without repository metadata there is no policy to apply: only a stored PAT
  // can answer, and `resolveGitCredential` names the missing repository.
  if (!project || !hasRepo(project)) return readProjectPat(db, input.projectId);
  if (project.gitProvider === "github" && input.op === "webhook_admin") {
    const credential = await readProjectPat(db, input.projectId);
    if (!credential) throw new WebhookAdminUnavailableError();
    return credential;
  }
  if (input.op === "push" && input.actor) {
    const user = await resolveLinkedUserPushCredential(
      db,
      { ...project, ...requireRepo(project) },
      input.actor,
      input.fresh,
      input.rejectedUserCredential,
    );
    if (user) return user;
  }
  const [connection] = await resolveProjectConnections(db, [project]);
  if (!connection) return readProjectPat(db, input.projectId);
  if (!connection.ready) {
    if (connection.problems.every((problem) => problem.code === NO_CREDENTIAL_PROBLEM)) return null;
    throw new RepoNotReadyError(project.slug, connection.problems);
  }
  if (connection.candidate) return issueSelected(db, connection.candidate, input);
  return readProjectPat(db, input.projectId);
}

export async function resolveGitCredential(
  db: AppDbOrTx,
  input: GitCredentialRequest,
  refuseConvertedFetch?: () => never,
): Promise<ResolvedGitCredential> {
  const credential = await resolveOptionalGitCredential(db, input, refuseConvertedFetch);
  if (credential) return credential;
  const [project] = await db
    .select({
      slug: projects.slug,
      repoUrl: projects.repoUrl,
      defaultBranch: projects.defaultBranch,
      gitProvider: projects.gitProvider,
    })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project || !hasRepo(project)) throw new RepoRequiredError(project?.slug ?? input.projectId);
  throw new RepoNotReadyError(project.slug, [
    { code: NO_CREDENTIAL_PROBLEM, message: NO_CREDENTIAL_MESSAGE },
  ]);
}

/** Credential inputs for repository setup and cleanup of a frozen old repository. */
export async function resolveGitCredentialForSnapshot(
  db: AppDbOrTx,
  input: GitCredentialSnapshot,
): Promise<ResolvedGitCredential> {
  if (
    !resolverForTests &&
    input.provider === "github" &&
    input.op === "webhook_admin" &&
    !input.envelope
  )
    throw new WebhookAdminUnavailableError();
  const credential = resolverForTests
    ? await resolverForTests(db, input)
    : input.envelope
      ? pat(input.envelope, input.provider)
      : await resolveSnapshotCoverage(db, input);
  if (!credential) throw new GitProviderError("Repository git credential unavailable");
  await validateGitCredentialEnvelope(db, { ...input, envelope: credential.envelope });
  return credential;
}

async function resolveSnapshotCoverage(
  db: AppDbOrTx,
  input: GitCredentialSnapshot,
): Promise<ResolvedGitCredential> {
  const target = {
    projectId: input.projectId ?? null,
    accountId: input.accountId,
    provider: input.provider,
    repoUrl: input.repoUrl,
    forgeRepoId: input.forgeRepoId ?? null,
  };
  // A pinned integration only needs to still be a candidate; readiness problems don't apply.
  if (input.selectedIntegrationId) {
    const [loaded] = await loadConnectionInputs(db, [target], { candidatesOnly: true });
    const candidate = loaded?.candidates.find(
      (row) => row.integrationId === input.selectedIntegrationId,
    );
    if (!candidate)
      throw new GitProviderError("Repository coverage changed during validation", null, "invalid");
    return issueSelected(db, candidate, input);
  }
  const { connection } = await resolveTargetConnection(db, target, { hasPat: false });
  if (!connection.ready || !connection.candidate)
    throw new GitProviderError(connectionProblemText(connection.problems), null, "invalid");
  return issueSelected(db, connection.candidate, input);
}

/**
 * Re-read the selected authority while retaining its secret through commit.
 * Callers lock coverage integrations before projects, then call this helper.
 * Project PAT writers take the project before the secret.
 */
export async function currentCredentialAuthority(
  db: AppDbOrTx,
  projectId: string,
): Promise<GitCredentialAuthority | null> {
  const [project] = await db
    .select(credentialProjectSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project || project.upgradeHeld || !hasRepo(project)) return null;
  const [connection] = await resolveProjectConnections(db, [project]);
  if (!connection?.ready) return null;
  if (connection.candidate?.kind === "github_app") {
    return {
      kind: "app",
      integrationId: connection.candidate.integrationId,
      coverageFence: candidateFence(connection.candidate),
    };
  }
  const bot = connection.candidate?.kind === "gitlab_bot" ? connection.candidate : null;
  const [secret] = await db
    .select({ id: secrets.id, updatedAt: secrets.updatedAt })
    .from(secrets)
    .where(
      and(
        eq(secrets.scope, bot ? "account" : "project"),
        eq(secrets.scopeId, bot?.integrationId ?? projectId),
        eq(secrets.name, bot ? SECRET_NAMES.gitlabBotToken : SECRET_NAMES.gitToken),
        eq(secrets.accountId, project.accountId),
      ),
    )
    .for("share")
    .limit(1);
  if (!secret) return null;
  const identity = { secretId: secret.id, secretUpdatedAt: secret.updatedAt.toISOString() };
  return bot
    ? {
        kind: "bot",
        integrationId: bot.integrationId,
        coverageFence: candidateFence(bot),
        ...identity,
      }
    : { kind: "pat", ...identity };
}
