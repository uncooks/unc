import type { DispatchPolicy } from "@/server/runtime/dispatch-policy";
import { and, eq, sql } from "drizzle-orm";
import { gitTransportTokenBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import { accountKeys } from "@/server/db/schema";
import type {
  GitCredentialPrincipal,
  CoverageFence,
  UserCredentialFence,
} from "@/lib/connection-label";
import {
  CredentialKeyRetiredError,
  GitProviderError,
  ProjectRepositoryMismatchError,
  RepositoryIdLookupUnavailableError,
} from "@/server/git/errors";
import { requireSecretBinding } from "@/server/kbs/bindings";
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
  mintOnMiss?: import("./github-app/client").InstallationTokenOptions["mintOnMiss"];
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
