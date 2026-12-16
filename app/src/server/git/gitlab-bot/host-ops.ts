import type { SealedEnvelope } from "@/lib/sealed-secret";
import { GITLAB_BOT_NOT_A_BOT_MESSAGE } from "@/lib/gitlab-bot";
import type { GitlabBotMembership, GitlabBotTokenKind } from "@/server/db/json-types";
import type { ResolvedGitCredential } from "@/server/git/credentials";
import { GitProviderError } from "@/server/git/errors";
import { createGitlabHostProvider } from "@/server/git/provider";
import type { GitlabProjectsCursor, RepositoryObservation } from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { gitlabBotTokenKind } from "./config";

export interface GitlabBotIdentity {
  userId: string;
  username: string;
  bot: boolean;
  tokenExpiresAt: string | null;
}

export interface GitlabBotProject {
  id: string;
  pathWithNamespace: string;
  httpUrlToRepo: string;
  defaultBranch: string | null;
}

/** Host-scoped GitLab calls, run by a connected runtime. */
export interface GitlabHostOps {
  identity(): Promise<GitlabBotIdentity>;
  coverage(
    userId: string,
    strict?: boolean,
  ): Promise<
    | {
        paginationComplete?: true;
        memberships: GitlabBotMembership[];
        writeEvidence?: { canPush: boolean; tokenExpiresAt: string | null };
        repositoryObservations?: RepositoryObservation[];
      }
    | {
        denied: "transient" | "unverified";
        observationsAccounted?: true;
        repositoryObservations: RepositoryObservation[];
      }
  >;
  projects(input: {
    coverage: { kind: "group" | "project"; path: string }[];
    cursor?: GitlabProjectsCursor | null;
    pageSize?: number | null;
  }): Promise<{ projects: GitlabBotProject[]; nextCursor: GitlabProjectsCursor | null }>;
  lookup(
    path: string,
  ): Promise<{ id: string; pathWithNamespace: string; defaultBranch: string | null }>;
}

export interface GitlabHostOpsInput {
  accountId: string;
  host: string;
  credential: ResolvedGitCredential;
}

let hostOpsForTests: ((input: GitlabHostOpsInput) => GitlabHostOps) | null = null;

/** Points every bot host call at a fake GitLab. */
export function setGitlabHostOpsForTests(
  factory: ((input: GitlabHostOpsInput) => GitlabHostOps) | null,
): void {
  if (process.env.NODE_ENV !== "test") throw new Error("GitLab host ops override is test-only");
  hostOpsForTests = factory;
}

export function gitlabHostOps(db: AppDbOrTx, input: GitlabHostOpsInput): GitlabHostOps {
  if (hostOpsForTests) return hostOpsForTests(input);
  const provider = createGitlabHostProvider(db, input);
  return {
    identity: () => provider.gitlabBotIdentity(),
    coverage: (userId, strict) => provider.gitlabBotCoverageResult(userId, strict),
    projects: (request) => provider.gitlabBotProjects(request),
    lookup: (path) => provider.gitlabProjectLookup(path),
  };
}

/** A browser-sealed token that has no stored row yet: no fence, no expiry retry. */
export function unsavedBotCredential(envelope: SealedEnvelope): ResolvedGitCredential {
  return {
    envelope,
    authScheme: "gitlab_private_token",
    principal: "gitlab_bot",
    expiresAt: null,
    coverageFence: null,
    authority: null,
  };
}

/** The token's user is not a GitLab bot user. */
export class GitlabNotABotError extends Error {
  constructor() {
    super(GITLAB_BOT_NOT_A_BOT_MESSAGE);
    this.name = "GitlabNotABotError";
  }
}

export interface GitlabBotProbe {
  botUserId: string;
  botLogin: string;
  tokenKind: GitlabBotTokenKind;
  tokenExpiresAt: string | null;
  /** Every direct membership at any level, sorted by path. */
  canPush?: boolean;
  namespaces: GitlabBotMembership[];
}

/** Identity, bot check, then direct memberships. Nothing is stored. */
export async function probeGitlabBot(
  ops: GitlabHostOps,
  observe?: (observations: readonly RepositoryObservation[], accounted?: boolean) => void,
  strict = false,
): Promise<GitlabBotProbe> {
  const identity = await ops.identity();
  if (!identity.bot) throw new GitlabNotABotError();
  const result = await ops.coverage(identity.userId, strict);
  if (strict && "denied" in result && result.observationsAccounted)
    observe?.(result.repositoryObservations, true);
  else if (result.repositoryObservations?.length) observe?.(result.repositoryObservations);
  if ("denied" in result)
    throw new GitProviderError(
      "Incomplete bot coverage evidence",
      result.denied === "transient" ? 503 : null,
      result.denied,
    );
  if (strict && (!result.paginationComplete || !result.writeEvidence))
    throw new GitProviderError("Incomplete enumeration", null, "unverified");
  const { memberships, writeEvidence } = result;
  const namespaces = memberships
    .map((entry) => ({ ...entry, path: entry.path.toLowerCase() }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : 1));
  return {
    botUserId: identity.userId,
    botLogin: identity.username,
    tokenKind: gitlabBotTokenKind(identity.username),
    tokenExpiresAt: writeEvidence ? writeEvidence.tokenExpiresAt : identity.tokenExpiresAt,
    canPush: writeEvidence?.canPush,
    namespaces,
  };
}

/** GitLab rejected the token itself. */
export function isGitlabTokenRejected(error: Error): boolean {
  return (
    error instanceof GitProviderError &&
    (error.errorClass === "unauthorized" || error.statusCode === 401)
  );
}
