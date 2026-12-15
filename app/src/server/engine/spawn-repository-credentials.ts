import { executionFetchCredentialWitnessSchema } from "@/server/git/remote-credential-contract";
import type { RuntimeSpawnAttempt } from "@/server/task-state/effects/runtime-spawn-contract";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { sealedEnvelopeSchema } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import type { SpawnRepoExpiry } from "@/server/db/json-types";
import type { AgentExecutionRepo } from "@/server/db/schema";
import type { LinkedRepoOwner } from "./spawn-repo-owner";
import { gitOwnersMatch } from "./repo";
import { projectLinks, spawnCredentialWitnesses } from "@/server/db/schema";
import type { GitConfigInput, LinkedRepoInput } from "@/server/runtime/commands";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import {
  assertExecutionCredentialFences,
  renewExecutionFetchCredential,
  restoreExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import {
  projectHasRepositoryRows,
  taskRepositoryExecutionEnabled,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";
import {
  assertSpawnGitExecution,
  resolveAgentSnapshotTarget,
  resolveStoredReadOnlyExecutionTarget,
  type AgentExecutionTarget,
} from "./agent-execution-repo";
import { attributedCredentialExpired, credentialRepoIdentity } from "./credential-expiry";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

const spawnRemoteCredentialSchema = z.strictObject({
  witness: executionFetchCredentialWitnessSchema,
  envelope: sealedEnvelopeSchema,
  owner: verifiedRepositoryOwnerSchema,
  linkedBranch: z.string().min(1).optional(),
  linkedDirectory: z.string().min(1).optional(),
});

export type SpawnRemoteCredential = z.infer<typeof spawnRemoteCredentialSchema>;

export const spawnRepoExpirySchema = z.strictObject({
  repoUrl: z.string(),
  expiresAt: z.iso.datetime().nullable(),
  remote: spawnRemoteCredentialSchema.optional(),
});
export const spawnRepoExpiriesSchema = z.array(spawnRepoExpirySchema).max(65);

export function spawnRepoExpiry(repo: GitConfigInput | LinkedRepoInput): SpawnRepoExpiry {
  const expiry = {
    repoUrl: credentialRepoIdentity(repo.repoUrl),
    expiresAt: repo.expiresAt?.toISOString() ?? null,
  };
  if (!repo.remoteCredential) return expiry;
  return spawnRepoExpirySchema.parse({
    ...expiry,
    remote: {
      witness: repo.remoteCredential,
      envelope: repo.gitToken,
      owner: repo.verifiedOwner,
      ...("defaultBranch" in repo
        ? { linkedBranch: repo.defaultBranch, linkedDirectory: repo.dirName }
        : {}),
    },
  });
}

export function spawnCredentialAccounts(expiries: readonly SpawnRepoExpiry[]) {
  return expiries.flatMap(({ remote }) => (remote ? [{ anchor: remote.witness.anchor }] : []));
}

export function hasBoundMainCredential(expiries: readonly SpawnRepoExpiry[]) {
  return expiries.some(({ remote }) => remote && remote.linkedBranch === undefined);
}

export function isBoundLinkedCredential(
  expiries: readonly SpawnRepoExpiry[],
  repo: LinkedRepoOwner,
) {
  return expiries.some(
    ({ remote }) =>
      remote?.linkedBranch !== undefined &&
      remote.linkedBranch === repo.defaultBranch &&
      remote.linkedDirectory === repo.dirName &&
      remote.witness.anchor.projectId === repo.credentialProjectId &&
      remote.witness.transportUrl === repo.repoUrl &&
      gitOwnersMatch(remote.owner, repo.verifiedOwner),
  );
}

async function lockScopedLink(tx: Tx, hostId: string, projectId: string, accountId: string) {
  if (hostId === projectId) return;
  const [link] = await tx
    .select({ id: projectLinks.id })
    .from(projectLinks)
    .where(
      and(
        eq(projectLinks.sourceProjectId, hostId),
        eq(projectLinks.targetProjectId, projectId),
        eq(projectLinks.accountId, accountId),
      ),
    )
    .for("share");
  if (!link) throw new SessionSupersededError("Spawn repository scope link changed");
}

function assertExpiryMatchesWitness(expiry: SpawnRepoExpiry, remote: SpawnRemoteCredential) {
  if (
    expiry.expiresAt !== remote.witness.expiresAt ||
    expiry.repoUrl !== credentialRepoIdentity(remote.witness.transportUrl)
  )
    throw new SessionSupersededError("Spawn credential evidence changed");
}

export async function assertSpawnRepositoryCredentials(
  tx: Tx,
  task: TaskExecutionRepositoryInput,
  snapshot: AgentExecutionRepo | null,
  expiries: readonly SpawnRepoExpiry[],
) {
  const bound = expiries.filter(({ remote }) => remote !== undefined);
  const credentials = [];
  if (snapshot?.kind === "git") {
    const target = await resolveAgentSnapshotTarget(tx, task, snapshot);
    if (target.pinnedRepository) {
      const main = bound.filter(({ remote }) => remote?.linkedBranch === undefined);
      const entry = main[0];
      if (main.length !== 1 || !entry?.remote)
        throw new SessionSupersededError("Bound spawn repository credential is missing");
      const { remote } = entry;
      assertExpiryMatchesWitness(entry, remote);
      assertSpawnGitExecution(
        {
          credentialProjectId: remote.witness.anchor.projectId,
          repoUrl: remote.witness.transportUrl,
          verifiedOwner: remote.owner,
        },
        snapshot,
      );
      await lockScopedLink(tx, task.projectId, snapshot.projectId, target.project.accountId);
      credentials.push(
        restoreExecutionFetchCredential(
          target.pinnedRepository,
          remote.witness,
          remote.envelope,
          remote.witness.transportUrl,
        ),
      );
    } else if (hasBoundMainCredential(bound)) {
      throw new SessionSupersededError("Spawn repository no longer has a verified bound route");
    }
  } else if (hasBoundMainCredential(bound)) {
    throw new SessionSupersededError("Bound spawn repository no longer owns the agent");
  }

  for (const entry of bound) {
    const { remote } = entry;
    if (!remote?.linkedBranch) continue;
    if (snapshot?.kind !== "scratch")
      throw new SessionSupersededError("Linked spawn repository has no scratch workspace");
    assertExpiryMatchesWitness(entry, remote);
    const target = await resolveStoredReadOnlyExecutionTarget(tx, task.projectId, {
      kind: "git",
      projectId: remote.witness.anchor.projectId,
      repoUrl: remote.witness.transportUrl,
      effectiveRepoUrl: remote.witness.transportUrl,
      defaultBranch: remote.linkedBranch,
      gitProvider: remote.owner.provider,
      verifiedOwner: remote.owner,
      readOnly: true,
    });
    if (!target.pinnedRepository || target.project.slug !== remote.linkedDirectory)
      throw new SessionSupersededError(
        "Linked spawn repository no longer has a verified bound route or directory",
      );
    await lockScopedLink(tx, task.projectId, target.project.id, target.project.accountId);
    credentials.push(
      restoreExecutionFetchCredential(
        target.pinnedRepository,
        remote.witness,
        remote.envelope,
        remote.witness.transportUrl,
      ),
    );
  }
  await assertExecutionCredentialFences(tx, credentials);
}

export async function assertLegacyLinkedSpawnAllowed(tx: Tx, projectId?: string) {
  if (
    !projectId ||
    taskRepositoryExecutionEnabled() ||
    (await projectHasRepositoryRows(tx, projectId))
  )
    throw new SessionSupersededError("Linked spawn repository requires bound credential evidence");
}

export function restoreSpawnRepoCredential(target: AgentExecutionTarget, expiry: SpawnRepoExpiry) {
  const { remote } = spawnRepoExpirySchema.parse(expiry);
  if (!target.pinnedRepository || !remote)
    throw new SessionSupersededError("Original bound spawn credential is missing");
  assertExpiryMatchesWitness(expiry, remote);
  assertSpawnGitExecution(
    {
      credentialProjectId: remote.witness.anchor.projectId,
      repoUrl: remote.witness.transportUrl,
      verifiedOwner: remote.owner,
    },
    target.snapshot,
  );
  return restoreExecutionFetchCredential(
    target.pinnedRepository,
    remote.witness,
    remote.envelope,
    remote.witness.transportUrl,
  );
}

export async function renewSpawnRepoCredential(
  db: AppDb,
  target: AgentExecutionTarget,
  expiry: SpawnRepoExpiry,
) {
  if (!target.pinnedRepository)
    throw new SessionSupersededError("Original bound spawn repository is missing");
  return renewExecutionFetchCredential(
    db,
    target.pinnedRepository,
    restoreSpawnRepoCredential(target, expiry),
  );
}

export async function readSpawnReissueExpiries(db: AppDb, attempt: RuntimeSpawnAttempt) {
  const root = attempt.credentialReissueRoot;
  if (!root || !attempt.credentialReissueRepo || root === attempt.commandId)
    throw new SessionSupersededError("Credential reissue owner is missing");
  const [original] = await db
    .select()
    .from(spawnCredentialWitnesses)
    .where(
      and(
        eq(spawnCredentialWitnesses.commandId, root),
        eq(spawnCredentialWitnesses.rootCommandId, root),
        eq(spawnCredentialWitnesses.effectId, attempt.effectId),
        eq(spawnCredentialWitnesses.taskId, attempt.taskId),
        eq(spawnCredentialWitnesses.agentId, attempt.agentId),
        eq(spawnCredentialWitnesses.runtimeId, attempt.runtimeId),
        eq(spawnCredentialWitnesses.generation, attempt.executionGeneration),
        eq(spawnCredentialWitnesses.reissued, true),
      ),
    );
  if (
    !original ||
    original.incarnation === attempt.spawnIncarnationId ||
    !attributedCredentialExpired(original.repoExpiries, attempt.credentialReissueRepo)
  )
    throw new SessionSupersededError("Original spawn credential evidence is missing");
  return spawnRepoExpiriesSchema.parse(original.repoExpiries);
}

export async function restoreLinkedSpawnCredentials(
  db: AppDb,
  taskProjectId: string,
  repos: readonly LinkedRepoInput[],
  expiries: readonly SpawnRepoExpiry[],
  failedRepo: string,
) {
  return Promise.all(
    repos.map(async (repo) => {
      const matches = expiries.filter(
        ({ remote }) =>
          remote?.linkedBranch === repo.defaultBranch &&
          remote.linkedDirectory === repo.dirName &&
          remote.witness.anchor.projectId === repo.credentialProjectId &&
          remote.witness.transportUrl === repo.repoUrl,
      );
      const entry = matches[0];
      if (!entry || matches.length !== 1 || !entry.remote)
        throw new SessionSupersededError("Original linked spawn credential evidence is missing");
      const { remote } = entry;
      const target = await resolveStoredReadOnlyExecutionTarget(db, taskProjectId, {
        kind: "git",
        projectId: remote.witness.anchor.projectId,
        repoUrl: repo.repoUrl,
        effectiveRepoUrl: repo.repoUrl,
        defaultBranch: repo.defaultBranch,
        gitProvider: remote.owner.provider,
        verifiedOwner: remote.owner,
        readOnly: true,
      });
      assertSpawnGitExecution(repo, target.snapshot);
      const credential =
        entry.repoUrl === failedRepo
          ? await renewSpawnRepoCredential(db, target, entry)
          : restoreSpawnRepoCredential(target, entry);
      return {
        ...repo,
        remoteCredential: credential.witness,
        gitToken: credential.envelope,
        authScheme: credential.authScheme,
        expiresAt: credential.expiresAt,
      };
    }),
  );
}
