import { isDeepStrictEqual } from "node:util";
import type { RuntimeSpawnAttempt } from "@/server/task-state/effects/runtime-spawn-contract";
import { and, eq, inArray, or } from "drizzle-orm";
import { SLUG_REGEX } from "@/lib/slug-regex";
import type { AppDb } from "@/server/db/client";
import type { SpawnRepoExpiry } from "@/server/db/json-types";
import type { AgentExecutionRepo } from "@/server/db/schema";
import {
  spawnRepoExpiriesSchema,
  spawnRepoExpirySchema,
  type LinkedRepoOwner,
  type SpawnRemoteCredential,
} from "@/server/task-state/spawn-dispatch-contract";
import { gitOwnersMatch } from "./repo";
import { projectLinks, spawnCredentialWitnesses, taskEffects } from "@/server/db/schema";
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
import {
  assertSpawnGitExecution,
  resolveAgentSnapshotTarget,
  resolveStoredReadOnlyExecutionTarget,
  type AgentExecutionTarget,
} from "./agent-execution-repo";
import { attributedCredentialExpired, credentialRepoIdentity } from "./credential-expiry";
import { assertLinkedRepoScratchHost } from "./linked-repos";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export function spawnRepoExpiry(repo: GitConfigInput | LinkedRepoInput): SpawnRepoExpiry {
  const expiry = {
    repoUrl: credentialRepoIdentity(repo.repoUrl),
    expiresAt: repo.expiresAt?.toISOString() ?? null,
  };
  if (!repo.remoteCredential) return expiry;
  return spawnRepoExpirySchema.parse({
    ...expiry,
    ...("legacyPark" in repo && repo.legacyPark ? { legacyPark: repo.legacyPark } : {}),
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

// Credential retries retain the original predecessor, not checkout-local
// observations or information about another task.
export function durableExpiries(expiries: readonly SpawnRepoExpiry[]) {
  return expiries.map((item) => {
    if (!item.legacyPark) return item;
    const legacyPark = { ...item.legacyPark };
    delete legacyPark.localBranch;
    delete legacyPark.wakeGeneration;
    delete legacyPark.siblings;
    return { ...item, legacyPark };
  });
}

export function assertParkedSpawn(
  agent: {
    runtimeId: string | null;
    executionGeneration: number;
    executionRepo: AgentExecutionRepo | null;
    worktreePath: string | null;
    branchName: string;
  },
  expiries: readonly SpawnRepoExpiry[],
  retry = false,
) {
  const park = agent.executionRepo?.kind === "git" ? agent.executionRepo.legacyPark : undefined;
  const witnesses = expiries.filter((e) => e.legacyPark !== undefined);
  const witness = witnesses[0];
  const actual = witness?.legacyPark ? { ...witness.legacyPark } : undefined;
  if (actual) delete actual.siblings;
  const expected = park ? { ...park } : undefined;
  if (retry && expected) {
    delete expected.localBranch;
    delete expected.wakeGeneration;
  }
  if (
    !isDeepStrictEqual(expected, actual) ||
    (park &&
      (witnesses.length !== 1 ||
        !witness?.remote ||
        witness.remote.linkedBranch !== undefined ||
        agent.executionRepo?.kind !== "git" ||
        agent.executionRepo.repoUrl !== park.frozenRepoUrl ||
        agent.runtimeId !== park.runtimeId ||
        agent.executionGeneration !== (park.wakeGeneration ?? park.executionGeneration) ||
        (park.localBranch && agent.branchName !== park.localBranch.branch) ||
        agent.worktreePath !== park.worktreePath))
  )
    throw new SessionSupersededError("Parked spawn predecessor changed");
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
  return expiries.some(({ remote }) => matchesLinkedCredential(remote, repo));
}

function matchesLinkedCredential(remote: SpawnRemoteCredential | undefined, repo: LinkedRepoOwner) {
  return (
    remote?.linkedBranch !== undefined &&
    remote.linkedBranch === repo.defaultBranch &&
    remote.linkedDirectory === repo.dirName &&
    remote.witness.anchor.projectId === repo.credentialProjectId &&
    remote.witness.transportUrl === repo.repoUrl &&
    gitOwnersMatch(remote.owner, repo.verifiedOwner)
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
  linkedOwners: readonly LinkedRepoOwner[] = [],
  requireCurrentLinkedSlug = true,
) {
  const bound = expiries.filter(({ remote }) => remote !== undefined);
  const linked = bound.filter(({ remote }) => remote?.linkedBranch !== undefined);
  if (
    new Set(linkedOwners.map((repo) => repo.dirName)).size !== linkedOwners.length ||
    new Set(linkedOwners.map((repo) => repo.credentialProjectId)).size !== linkedOwners.length ||
    linked.some(
      ({ remote }) =>
        linkedOwners.filter((repo) => matchesLinkedCredential(remote, repo)).length !== 1,
    ) ||
    linkedOwners.some(
      (repo) => linked.filter(({ remote }) => matchesLinkedCredential(remote, repo)).length > 1,
    )
  )
    throw new SessionSupersededError("Linked spawn credential does not match the launch manifest");
  if (linked.length) await assertLinkedRepoScratchHost(tx, task.projectId);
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
    if (
      !target.pinnedRepository ||
      !remote.linkedDirectory ||
      !SLUG_REGEX.test(remote.linkedDirectory) ||
      (requireCurrentLinkedSlug && target.project.slug !== remote.linkedDirectory)
    )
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

async function readSpawnReissueExpiries(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
  kind: "start" | "wake",
) {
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
        eq(spawnCredentialWitnesses.kind, kind),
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

export interface SpawnCredentialUse {
  /** Metadata-only scalar history cannot replay an envelope. */
  kind: "legacy" | "bound" | "reissue";
  expiries: readonly SpawnRepoExpiry[];
  /** Present only on the first attempt to send a reissued command. */
  renewRepo?: string;
}

/** Reclaim a bound command only through the durable owner of that exact send. */
export async function readSpawnCredentialUse(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
): Promise<SpawnCredentialUse | null> {
  const rows = await db
    .select({
      current: spawnCredentialWitnesses,
      kind: taskEffects.effectKind,
      state: taskEffects.state,
      attemptState: taskEffects.attemptState,
      dispatchedAt: taskEffects.dispatchedAt,
      connectionSeq: taskEffects.dispatchConnectionSeq,
      instanceId: taskEffects.dispatchInstanceId,
    })
    .from(taskEffects)
    .leftJoin(
      spawnCredentialWitnesses,
      or(
        eq(spawnCredentialWitnesses.commandId, attempt.commandId),
        and(
          eq(spawnCredentialWitnesses.agentId, attempt.agentId),
          eq(spawnCredentialWitnesses.generation, attempt.executionGeneration),
          eq(spawnCredentialWitnesses.incarnation, attempt.spawnIncarnationId),
        ),
      ),
    )
    .where(
      and(
        eq(taskEffects.id, attempt.effectId),
        eq(taskEffects.taskId, attempt.taskId),
        eq(taskEffects.agentId, String(attempt.agentId)),
        eq(taskEffects.runtimeId, attempt.runtimeId),
        eq(taskEffects.executionGeneration, attempt.executionGeneration),
        eq(taskEffects.spawnIncarnationId, attempt.spawnIncarnationId),
        eq(taskEffects.originKey, attempt.originKey),
        eq(taskEffects.originCycle, attempt.originCycle),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
      ),
    )
    .limit(2);
  const effect = rows[0];
  if (
    effect?.state !== "leased" ||
    effect.attemptState === "dispatched" ||
    effect.dispatchedAt !== null ||
    effect.connectionSeq !== null ||
    effect.instanceId !== null
  )
    throw new SessionSupersededError("Spawn credential owner is missing or still dispatched");

  const kind = effect.kind === "runtime_wake" ? "wake" : "start";
  const current = effect.current;
  const root = attempt.credentialReissueRoot;
  if (current) {
    if (
      rows.length !== 1 ||
      current.commandId !== attempt.commandId ||
      current.rootCommandId !== (root ?? attempt.commandId) ||
      current.reissued !== (root !== undefined) ||
      current.effectId !== attempt.effectId ||
      current.taskId !== attempt.taskId ||
      current.agentId !== attempt.agentId ||
      current.runtimeId !== attempt.runtimeId ||
      current.generation !== attempt.executionGeneration ||
      current.incarnation !== attempt.spawnIncarnationId ||
      current.kind !== kind
    )
      throw new SessionSupersededError("Spawn credential witness does not own this command");
    const expiries = spawnRepoExpiriesSchema.parse(current.repoExpiries);
    if (
      root &&
      !expiries.some((entry) => entry.remote && entry.repoUrl === attempt.credentialReissueRepo)
    )
      throw new SessionSupersededError(
        "Reissued spawn has no replayable credential for this command",
      );
    return { expiries, kind: expiries.some((entry) => entry.remote) ? "bound" : "legacy" };
  }
  if (!root) return null;
  return {
    kind: "reissue",
    expiries: await readSpawnReissueExpiries(db, attempt, kind),
    renewRepo: attempt.credentialReissueRepo,
  };
}

export async function restoreLinkedSpawnCredentials(
  db: AppDb,
  taskProjectId: string,
  repos: readonly LinkedRepoInput[],
  expiries: readonly SpawnRepoExpiry[],
  failedRepo?: string,
) {
  const linked = expiries.filter(({ remote }) => remote?.linkedBranch !== undefined);
  if (linked.length !== repos.length)
    throw new SessionSupersededError("Original linked spawn manifest changed");
  return Promise.all(
    repos.map(async (repo) => {
      const matches = linked.filter(({ remote }) => matchesLinkedCredential(remote, repo));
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
        coverageFence: null,
      };
    }),
  );
}
