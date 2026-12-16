import { isDeepStrictEqual } from "node:util";
import { normalizeBranchName } from "@/lib/git-ref";
import { bindingMatches, gitTokenBinding } from "@/lib/sealed-secret";
import { SLUG_REGEX } from "@/lib/slug-regex";
import { effectiveGitRepoUrlSchema } from "@/server/git/verified-repository-owner";
import {
  prepareExecutionFetchCredential,
  renewExecutionFetchCredential,
  restoreExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import {
  projectHasRepositoryRows,
  readPinnedRepositoryReadiness,
  readProjectDefaultExecutionRepository,
  readFrozenProjectExecutionRepository,
} from "@/server/git/task-repository";
import {
  durableLinkedRepoSchema,
  durableSpawnLaunchSchema,
} from "@/server/task-state/durable-spawn-launch";
import { z } from "zod";
import {
  spawnRepoExpiriesSchema,
  type LinkedRepoOwner,
} from "@/server/task-state/spawn-dispatch-contract";
import {
  isBoundLinkedCredential,
  restoreLinkedSpawnCredentials,
  type SpawnCredentialUse,
} from "./spawn-repository-credentials";
import { derivedWireCommandIdSql } from "@/server/task-state/effects/current-push";
import { credentialRepoIdentity } from "./credential-expiry";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type GitActor,
} from "@/server/git/credentials";
import { projectGitRoute, projectRepoSelection } from "@/server/engine/repo";
/**
 * Linked-repo workspaces: read-only checkouts of directly linked projects'
 * repositories, placed inside a REPO-LESS manager-authority coordinator's scratch workspace.
 *
 * A collab superproject has no repository, so its manager spawns with
 * `gitConfig: null` and lands in an empty scratch directory —
 * it can read memories and descriptions but not a single line of code. When
 * that project has `project_links` to repo-backed projects, this is what puts
 * their code within reach: one detached-HEAD checkout per linked repo, named
 * by the target project's slug.
 *
 * Scope, deliberately narrow:
 *
 * - **Manager-authority coordinators only.** Other agents of a repo-less project keep
 *   the bare scratch workspace. The manager is the agent that decides what work
 *   exists and writes the briefs, so it is the one that needs to read the code.
 * - **Repo-less hosts only.** A repo-BACKED project's manager already stands in
 *   a branch checkout of its own repo; dropping sibling clones inside a real
 *   git worktree would show up as untracked directories in the agent's own repo.
 * - **Direct, same-account links only** — the same directed edge
 *   lookup: reverse and transitive links grant nothing.
 *
 * This module deliberately does NOT name that role column: the tripwire in
 * `tests/security/scope-project-not-authorization.test.ts` keeps an exact
 * inventory of files referencing it so each one stays security-reviewed, and
 * this file neither reads nor writes it — it resolves links from
 * `project_links` alone.
 *
 * Access is read-only in the way that matters: the runtime's bare clone keeps a
 * credential-free `remote.origin.url` and injects the token per fetch, so the
 * agent's shell has nothing to push with.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { SessionSupersededError, type AppDbOrTx } from "@/server/runtime/session-authority";
import {
  agents,
  events,
  projectGitRemotes,
  projectLinks,
  projects,
  spawnCredentialWitnesses,
  taskAgentResumeOwners,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import type { LinkedRepoInput } from "@/server/runtime/commands";
import {
  hasRepo,
  requireRepo,
  type MaybeRepoProject,
  type RepoProject,
} from "@/server/engine/repo";

/**
 * A resolved linked checkout. Identical to the wire payload on purpose:
 * `dirName` IS the linked project's slug, so the prompt has everything it needs
 * to name the directory without a second field that could drift from it.
 */
export type LinkedRepoWorkspace = LinkedRepoInput;

/**
 * The host project columns this resolver reads. All four repo columns are
 * required (nullable, but present) for the same reason `MaybeRepoProject`
 * requires them: a caller that selected fewer would silently look repo-less.
 */
export type LinkedRepoHostProject = MaybeRepoProject & {
  id: string;
  accountId: string;
};

async function hostHasRepository(
  db: AppDbOrTx,
  host: Pick<LinkedRepoHostProject, "id" | "accountId" | "repoUrl">,
): Promise<boolean> {
  const [remote] = await db
    .select({
      hasLiveRemote: sql<boolean | null>`bool_or(${projectGitRemotes.state} <> 'retired')`,
    })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.projectId, host.id),
        eq(projectGitRemotes.accountId, host.accountId),
      ),
    );
  // Remote history establishes authority even when every remote is retired.
  return remote?.hasLiveRemote ?? host.repoUrl !== null;
}

/** Call under the project lock that also fences repository attachment. */
export async function assertLinkedRepoScratchHost(tx: AppDbOrTx, projectId: string) {
  const [host] = await tx
    .select({ id: projects.id, accountId: projects.accountId, repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!host || (await hostHasRepository(tx, host)))
    throw new SessionSupersededError("Linked repository host no longer has a scratch workspace");
}

/**
 * Resolve the read-only checkouts a manager spawn on `runtimeId` should carry.
 *
 * Empty — never a throw — for every case that is not "repo-less host, linked
 * repo-backed targets". This runs on the spawn
 * path of every manager in the system, so it must not be able to take one down.
 */
export async function resolveLinkedRepoWorkspaces(
  db: AppDb,
  opts: {
    hostProject: LinkedRepoHostProject;
    runtimeId: string;
    actor?: GitActor;
    fresh?: boolean;
  },
): Promise<LinkedRepoWorkspace[]> {
  const { hostProject } = opts;
  if (await hostHasRepository(db, hostProject)) return [];
  const rows = await db
    .select({
      ...projectRepoSelection(),
    })
    .from(projectLinks)
    .innerJoin(projects, eq(projects.id, projectLinks.targetProjectId))
    .where(
      and(
        eq(projectLinks.accountId, hostProject.accountId),
        eq(projectLinks.sourceProjectId, hostProject.id),
        // The link row and the target row must agree on the account. The
        // composite FKs already force this; asserting it here keeps the join
        // honest if a future migration ever loosens them.
        eq(projects.accountId, hostProject.accountId),
      ),
    )
    // Stable order so the prompt, the payload and the manifest all agree.
    .orderBy(asc(projects.slug));

  const result: LinkedRepoWorkspace[] = [];
  for (const row of rows) {
    if (!SLUG_REGEX.test(row.slug)) throw missingLinkedManifest();
    const selected = await readProjectDefaultExecutionRepository(db, row);
    if (selected.kind === "scratch") continue;
    if (selected.kind === "pinned") {
      if (!(await readPinnedRepositoryReadiness(db, selected))?.ready) continue;
      const credential = await prepareExecutionFetchCredential(db, selected, opts.actor);
      result.push({
        dirName: row.slug,
        repoUrl: selected.repoUrl,
        verifiedOwner: selected.verifiedOwner,
        defaultBranch: selected.baseBranch,
        credentialProjectId: row.id,
        gitToken: credential.envelope,
        authScheme: credential.authScheme,
        expiresAt: credential.expiresAt,
        remoteCredential: credential.witness,
      });
      continue;
    }
    // A linked collab project or an unready legacy repository is context only.
    if (!hasRepo(row) || !row.connectionReady) continue;
    const repo = requireRepo(row);
    const route = projectGitRoute(row);
    if (!route)
      throw new SessionSupersededError("Linked repository verified identity is unavailable");
    const credential = await resolveGitCredential(db, {
      projectId: row.id,
      op: "fetch",
      actor: opts.actor ?? null,
      fresh: opts.fresh,
    });
    await verifyGitTransportOwner(db, {
      accountId: row.accountId,
      provider: route.verifiedOwner.provider,
      repoUrl: route.repoUrl,
      forgeRepoId: route.verifiedOwner.repositoryId,
      credential,
    });
    result.push({
      dirName: row.slug,
      ...route,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      defaultBranch: repo.defaultBranch,
      coverageFence: credential.coverageFence,
      expiresAt: credential.expiresAt,
      credentialProjectId: row.id,
    });
  }
  return result;
}

export function spawnRepoOwner(repo: LinkedRepoOwner): LinkedRepoOwner {
  return {
    credentialProjectId: repo.credentialProjectId,
    repoUrl: repo.repoUrl,
    verifiedOwner: repo.verifiedOwner,
    ...(repo.dirName === undefined ? {} : { dirName: repo.dirName }),
    ...(repo.defaultBranch === undefined ? {} : { defaultBranch: repo.defaultBranch }),
  };
}

export async function assertSpawnGitProject(
  tx: AppDbOrTx,
  hostProjectId: string,
  repo: LinkedRepoOwner,
): Promise<void> {
  if (!repo.credentialProjectId || !repo.verifiedOwner)
    throw new SessionSupersededError("Spawn repository owner is missing");
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, repo.credentialProjectId))
    .for("share");
  if (!project || projectGitRoute(project, repo.verifiedOwner)?.repoUrl !== repo.repoUrl)
    throw new SessionSupersededError("Spawn project repository owner changed");
  if (repo.credentialProjectId !== hostProjectId) {
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.sourceProjectId, hostProjectId),
          eq(projectLinks.targetProjectId, repo.credentialProjectId),
          eq(projectLinks.accountId, project.accountId),
        ),
      )
      .for("share");
    if (!link) throw new SessionSupersededError("Spawn repository scope link changed");
  }
}

/** Hold direct link and repository ownership through the synchronous socket send. */
export async function assertLinkedRepoWorkspaceOwners(
  tx: AppDbOrTx,
  opts: {
    taskId: string;
    runtimeId: string;
    repos: readonly LinkedRepoOwner[];
    requireCurrentSlug?: boolean;
  },
): Promise<void> {
  if (opts.repos.length === 0) return;
  const [host] = await tx
    .select({ id: projects.id, accountId: projects.accountId, repoUrl: projects.repoUrl })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, opts.taskId));
  if (!host || (await hostHasRepository(tx, host)))
    throw new SessionSupersededError("Linked repository host no longer has a scratch workspace");
  for (const repo of [...opts.repos].sort((a, b) =>
    (a.credentialProjectId ?? "").localeCompare(b.credentialProjectId ?? ""),
  )) {
    if (!repo.credentialProjectId)
      throw new SessionSupersededError("Linked repository credential owner is missing");
    if (!repo.dirName || !SLUG_REGEX.test(repo.dirName))
      throw new SessionSupersededError("Linked repository directory is invalid");
    const [target] = await tx
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, repo.credentialProjectId))
      .for("share");
    if (
      target?.accountId !== host.accountId ||
      (opts.requireCurrentSlug !== false && target.slug !== repo.dirName) ||
      !(await readFrozenLinkedTarget(tx, target, repo))
    )
      throw new SessionSupersededError("Linked repository identity changed");
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, host.accountId),
          eq(projectLinks.sourceProjectId, host.id),
          eq(projectLinks.targetProjectId, repo.credentialProjectId),
        ),
      )
      .for("share");
    if (!link) throw new SessionSupersededError("Linked repository access changed");
  }
}

function missingLinkedManifest() {
  return new SessionSupersededError(
    "Scratch manager linked repository manifest requires reconciliation",
  );
}

async function readFrozenLinkedTarget(db: AppDbOrTx, target: RepoProject, repo: LinkedRepoOwner) {
  if (!repo.verifiedOwner) return null;
  if (await projectHasRepositoryRows(db, target.id)) {
    if (!repo.defaultBranch) return null;
    const selection = await readFrozenProjectExecutionRepository(db, target, {
      kind: "git",
      projectId: target.id,
      repoUrl: repo.repoUrl,
      effectiveRepoUrl: repo.repoUrl,
      verifiedOwner: repo.verifiedOwner,
      gitProvider: repo.verifiedOwner.provider,
      defaultBranch: repo.defaultBranch,
      readOnly: true,
    });
    return selection.kind === "pinned" ? selection : null;
  }
  return projectGitRoute(target, repo.verifiedOwner)?.repoUrl === repo.repoUrl
    ? { kind: "legacy" as const }
    : null;
}

const manifestPayloadSchema = z.object({
  requestId: z.string().min(1),
  firstStart: z.literal(true).optional(),
  firstStartLinkedRepos: z.array(durableLinkedRepoSchema).max(64).optional(),
  launch: durableSpawnLaunchSchema.optional(),
});
type CapturedPayload = z.infer<typeof manifestPayloadSchema>;
type CapturedRepo = z.infer<typeof durableLinkedRepoSchema>;

function manifestCoordinates(repos: readonly CapturedRepo[]) {
  return repos.map((repo) => ({
    ...spawnRepoOwner(repo),
    defaultBranch: repo.defaultBranch,
  }));
}

function linkedManifestParts(payload: CapturedPayload, physical: boolean): CapturedRepo[][] {
  // A generic launch with an empty list and no committed scratch-manager launch
  // is not a manifest. A real durable manager launch can prove explicit [].
  const launch = payload.launch;
  const durable =
    physical && launch && launch.jwtRole !== "worker" && launch.gitConfig === null
      ? launch.linkedRepos
      : undefined;
  return [payload.firstStartLinkedRepos, durable].filter((part) => part !== undefined);
}

interface ScratchManagerLinkedRepoInput {
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "lastLifecycleEventId" | "executionGeneration" | "promptSnapshot"
  >;
  hostProject: LinkedRepoHostProject;
  runtimeId: string;
  actor?: GitActor;
  prepareCredentials: boolean;
  credentialUse?: SpawnCredentialUse | null;
}

/** Legacy dispatch records describe route and expiry, not a unique checkout. */
async function assertAcceptedLegacyLinkedManifest(
  db: AppDb,
  acceptedEffectIds: string[],
  manifest: readonly CapturedRepo[],
) {
  const effects = [...new Set(acceptedEffectIds)];
  if (!effects.length) throw missingLinkedManifest();
  const rows = await db
    .select({ expiries: spawnCredentialWitnesses.repoExpiries })
    .from(spawnCredentialWitnesses)
    .innerJoin(
      taskEffects,
      and(
        eq(taskEffects.id, spawnCredentialWitnesses.effectId),
        eq(taskEffects.taskId, spawnCredentialWitnesses.taskId),
        sql`${taskEffects.agentId} = ${spawnCredentialWitnesses.agentId}::text`,
        eq(taskEffects.runtimeId, spawnCredentialWitnesses.runtimeId),
        eq(taskEffects.executionGeneration, spawnCredentialWitnesses.generation),
        sql`${spawnCredentialWitnesses.rootCommandId} = ${spawnCredentialWitnesses.commandId}
          AND CASE WHEN ${taskEffects.payload}->>'credentialReissueRoot' IS NULL
            THEN ${taskEffects.spawnIncarnationId} = ${spawnCredentialWitnesses.incarnation}
              AND NOT ${spawnCredentialWitnesses.reissued}
            ELSE ${taskEffects.payload}->>'credentialReissueRoot' = ${spawnCredentialWitnesses.commandId}
              AND ${spawnCredentialWitnesses.reissued}
          END`,
      ),
    )
    .where(and(inArray(taskEffects.id, effects), eq(spawnCredentialWitnesses.kind, "start")));
  if (rows.length !== effects.length) throw missingLinkedManifest();
  const legacyKeys = (entries: readonly { repoUrl: string; expiresAt?: string | null }[]) =>
    entries
      .map(({ repoUrl, expiresAt }) =>
        JSON.stringify([credentialRepoIdentity(repoUrl), expiresAt ?? null]),
      )
      .sort();
  const legacy = legacyKeys(manifest.filter((repo) => repo.remoteCredential === undefined));
  const bound = manifest.filter((repo) => repo.remoteCredential !== undefined);
  for (const { expiries } of rows) {
    const parsed = spawnRepoExpiriesSchema.safeParse(expiries);
    if (!parsed.success || parsed.data.length !== manifest.length) throw missingLinkedManifest();
    if (
      !isDeepStrictEqual(
        legacyKeys(parsed.data.filter((entry) => entry.remote === undefined)),
        legacy,
      ) ||
      bound.some(
        (repo) =>
          parsed.data.filter((entry) => isBoundLinkedCredential([entry], repo)).length !== 1,
      )
    )
      throw missingLinkedManifest();
  }
}

/** Read the first-start manifest of this exact agent lineage, never a current project default. */
export async function loadScratchManagerLinkedRepos(
  db: AppDb,
  { agent, hostProject, actor, prepareCredentials, credentialUse }: ScratchManagerLinkedRepoInput,
): Promise<LinkedRepoWorkspace[] | null> {
  const agentId = String(agent.id);
  // A historical prompt identifies affected sessions only. Its text never
  // supplies a directory, branch or credential.
  const requiresManifest = agent.promptSnapshot?.includes("[linked repositories]") === true;
  if (!agent.lastLifecycleEventId) {
    if (requiresManifest) throw missingLinkedManifest();
    return null;
  }
  const ancestry = sql`WITH RECURSIVE ancestry AS (
        SELECT id, previous_lifecycle_event_id, dedupe_key, event_type, source, payload
        FROM events WHERE id = ${agent.lastLifecycleEventId}
          AND lifecycle_subject_kind = 'agent'
          AND lifecycle_task_id = ${agent.taskId} AND lifecycle_agent_id = ${agent.id}
        UNION
        SELECT e.id, e.previous_lifecycle_event_id, e.dedupe_key, e.event_type, e.source, e.payload
        FROM events e JOIN ancestry a ON e.id = a.previous_lifecycle_event_id
        WHERE e.lifecycle_subject_kind = 'agent'
          AND e.lifecycle_task_id = ${agent.taskId} AND e.lifecycle_agent_id = ${agent.id}
      )
`;
  const acceptedInLineage = sql<boolean>`EXISTS (
    ${ancestry}
    SELECT 1 FROM ancestry spawned
    WHERE spawned.event_type = 'AgentLifecycleSpawned'
      AND spawned.payload->>'spawnIncarnationId' = ${taskEffects.spawnIncarnationId}
      AND spawned.payload->>'runtimeId' = ${taskEffects.runtimeId}
      AND spawned.payload->>'executionGeneration' = ${taskEffects.executionGeneration}::text
  )`;
  // A reissue consumes the initial witness and rotates the effect in place.
  // The explicitly named root must prove the original command and failure
  // edge to the current incarnation, not another attempt on the same agent.
  const requestId = sql`${taskEffects.payload}->>'requestId'`;
  const credentialReissueRoot = sql`${taskEffects.payload}->>'credentialReissueRoot'`;
  const incarnation = sql`requested.payload->>'spawnIncarnationId'`;
  const consumedRoot = sql`EXISTS (
    SELECT 1 FROM spawn_credential_witnesses w
    JOIN ancestry failed ON failed.event_type = 'AgentLifecycleSpawnFailed'
      AND failed.payload->>'spawnIncarnationId' = w.incarnation
      AND failed.payload->>'runtimeId' = w.runtime_id
      AND failed.payload->>'executionGeneration' = w.generation::text
    JOIN ancestry successor ON successor.previous_lifecycle_event_id = failed.id
      AND successor.event_type = 'AgentLifecycleSpawnRequested'
      AND successor.source = 'system'
      AND successor.dedupe_key = regexp_replace(failed.dedupe_key, ':agent$', ':credential-reissue')
      AND successor.dedupe_key LIKE 'runtime-signal:%:credential-reissue'
      AND successor.payload->>'spawnIncarnationId' = ${taskEffects.spawnIncarnationId}
      AND successor.payload->>'runtimeId' = w.runtime_id
      AND successor.payload->>'executionGeneration' = w.generation::text
    WHERE w.effect_id = ${taskEffects.id} AND w.task_id = ${agent.taskId}
      AND w.agent_id = ${agent.id} AND w.runtime_id = ${taskEffects.runtimeId}
      AND w.generation = ${taskEffects.executionGeneration}
      AND w.kind = 'start' AND w.reissued
      AND w.command_id = (${credentialReissueRoot}) AND w.root_command_id = w.command_id
      AND w.command_id = CASE WHEN ${taskEffects.payload} ? 'transientRetries'
        THEN ${derivedWireCommandIdSql(sql`'first-start-retry:' || (${requestId}) || ':' || w.incarnation`)}
        ELSE (${requestId}) END
      AND (
        w.incarnation = (${incarnation})
        OR (${taskEffects.payload} ? 'transientRetries' AND EXISTS (
          SELECT 1 FROM ancestry retry WHERE retry.event_type = 'AgentLifecycleSpawnRequested'
            AND retry.source = 'system' AND retry.dedupe_key LIKE 'runtime-signal:%:first-start-retry'
            AND retry.payload->>'spawnIncarnationId' = w.incarnation
            AND retry.payload->>'runtimeId' = w.runtime_id
            AND retry.payload->>'executionGeneration' = w.generation::text
        ))
      )
  )`;
  // The canonical effect is keyed by the task lifecycle event. Its counterpart
  // in the agent chain shares the exact first-start command key.
  const effects = await db
    .select({
      effect: taskEffects,
      physical: acceptedInLineage,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.agentId, agentId),
        eq(taskEffects.target, agentId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        sql`EXISTS (
      ${ancestry}
      SELECT 1 FROM events origin JOIN ancestry requested ON
        requested.event_type = 'AgentLifecycleSpawnRequested'
        AND requested.dedupe_key =
          'first-start-agent-spawn:' || substr(origin.dedupe_key, length('task-first-start:') + 1)
          || ':' || ${agentId}
      WHERE ${taskEffects.originKey} = 'lifecycle:' || origin.id
        AND origin.lifecycle_task_id = ${agent.taskId} AND origin.lifecycle_subject_kind = 'task'
        AND origin.event_type IN ('TaskExecutionStarted', 'TaskPlanningStarted')
        AND origin.dedupe_key LIKE 'task-first-start:%'
        AND origin.payload->>'cycle' = ${taskEffects.originCycle}::text
        AND requested.payload->>'runtimeId' = ${taskEffects.runtimeId}
        AND requested.payload->>'executionGeneration' = ${taskEffects.executionGeneration}::text
        AND ((${credentialReissueRoot}) IS NULL AND (
          (${incarnation}) = ${taskEffects.spawnIncarnationId}
          OR EXISTS (
            SELECT 1 FROM spawn_credential_witnesses w
            WHERE w.effect_id = ${taskEffects.id} AND w.task_id = ${agent.taskId}
              AND w.agent_id = ${agent.id} AND w.runtime_id = ${taskEffects.runtimeId}
              AND w.generation = ${taskEffects.executionGeneration}
              AND w.incarnation = (${incarnation})
              AND w.kind = 'start' AND NOT w.reissued
              AND w.command_id = (${requestId}) AND w.root_command_id = w.command_id
          )
        ) OR ${consumedRoot})
      UNION ALL
      SELECT 1 FROM ancestry requested JOIN ancestry baseline
        ON baseline.id = requested.previous_lifecycle_event_id
        AND baseline.event_type = 'AgentLifecycleCreated'
      WHERE requested.event_type = 'AgentLifecycleSpawnRequested'
        AND requested.dedupe_key = 'durable-spawn:' || (${taskEffects.payload}->>'requestId')
        AND ${taskEffects.originKey} = 'durable_spawn:' || (${taskEffects.payload}->>'requestId')
        AND requested.payload->>'runtimeId' = ${taskEffects.runtimeId}
        AND requested.payload->>'executionGeneration' = ${taskEffects.executionGeneration}::text
        AND ((${credentialReissueRoot}) IS NULL AND
          (${incarnation}) = ${taskEffects.spawnIncarnationId} OR ${consumedRoot})
    )`,
      ),
    );
  if (effects.length === 0) {
    const [head] = await db
      .select({
        canonicalBirth: sql<boolean>`EXISTS (
        ${ancestry}
        SELECT 1 FROM ancestry WHERE event_type = 'AgentLifecycleSpawnRequested'
          AND dedupe_key LIKE 'first-start-agent-spawn:%'
      )`,
      })
      .from(events)
      .where(eq(events.id, agent.lastLifecycleEventId));
    if (head?.canonicalBirth || requiresManifest) throw missingLinkedManifest();
    return null;
  }
  const [entry] = effects;
  const birth = entry?.effect;
  if (
    effects.length !== 1 ||
    !birth ||
    birth.executionGeneration === null ||
    birth.executionGeneration > agent.executionGeneration
  )
    throw missingLinkedManifest();
  const payload = manifestPayloadSchema.safeParse(birth.payload);
  if (
    !payload.success ||
    (birth.originKey.startsWith("lifecycle:") && payload.data.firstStart !== true)
  )
    throw missingLinkedManifest();
  const birthPhysical =
    birth.state === "succeeded" && birth.dispatchedAt !== null && entry.physical;
  const parts = linkedManifestParts(payload.data, birthPhysical);
  const acceptedEffectIds = birthPhysical ? [birth.id] : [];
  const copies = await db
    .select({
      id: taskEffects.id,
      payload: taskEffects.payload,
      physical: sql<boolean>`${taskEffects.dispatchedAt} IS NOT NULL AND ${acceptedInLineage}`,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, birth.taskId),
        eq(taskEffects.agentId, agentId),
        eq(taskEffects.target, agentId),
        eq(taskEffects.originCycle, birth.originCycle),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.state, "succeeded"),
        sql`EXISTS (
        ${ancestry}
        SELECT 1 FROM ancestry e WHERE ${taskEffects.originKey} = 'lifecycle:' || e.id
          AND e.event_type = 'AgentLifecycleSpawnRequested'
          AND e.payload->>'spawnIncarnationId' = ${taskEffects.spawnIncarnationId}
          AND e.payload->>'executionGeneration' = ${taskEffects.executionGeneration}::text
          AND e.payload->>'runtimeId' = ${taskEffects.runtimeId}
          AND (
            ${taskEffects.payload}->'firstStartRecovery'->>'canonicalSpawnEffectId' = ${birth.id}
            OR (
              e.dedupe_key LIKE 'pause-successor:%'
              AND e.payload->>'replacesStoppedIncarnationId' = ${birth.spawnIncarnationId}
              AND ${taskEffects.executionGeneration} = ${birth.executionGeneration}
              AND ${taskEffects.payload}->>'startConfigurationHash' =
                (SELECT payload->>'startConfigurationHash' FROM task_effects WHERE id = ${birth.id})
            )
          )
      )`,
      ),
    );
  const [resume] = await db
    .select()
    .from(taskAgentResumeOwners)
    .where(
      and(
        eq(taskAgentResumeOwners.taskId, birth.taskId),
        eq(taskAgentResumeOwners.agentId, agent.id),
        eq(taskAgentResumeOwners.runtimeId, birth.runtimeId ?? ""),
        eq(taskAgentResumeOwners.predecessorExecutionGeneration, birth.executionGeneration),
        eq(taskAgentResumeOwners.predecessorSpawnIncarnationId, birth.spawnIncarnationId ?? ""),
      ),
    );
  for (const copy of [
    ...copies,
    ...(resume?.acceptedLaunch?.requestId === payload.data.requestId
      ? [
          {
            payload: resume.acceptedLaunch,
            physical: birth.dispatchedAt !== null && entry.physical,
          },
        ]
      : []),
  ]) {
    const parsed = manifestPayloadSchema.safeParse(copy.payload);
    if (!parsed.success || parsed.data.firstStart !== true) throw missingLinkedManifest();
    parts.push(...linkedManifestParts(parsed.data, copy.physical));
  }
  for (const copy of copies) {
    if (copy.physical) acceptedEffectIds.push(copy.id);
  }
  const [manifest] = parts;
  if (
    !manifest ||
    parts.some(
      (copy) => !isDeepStrictEqual(manifestCoordinates(copy), manifestCoordinates(manifest)),
    )
  )
    throw missingLinkedManifest();
  if (
    new Set(manifest.map((repo) => repo.dirName)).size !== manifest.length ||
    new Set(manifest.map((repo) => repo.credentialProjectId)).size !== manifest.length
  )
    throw missingLinkedManifest();
  const resolved = await Promise.all(
    manifest.map(async (repo) => {
      const branch = normalizeBranchName(repo.defaultBranch);
      if (
        !SLUG_REGEX.test(repo.dirName) ||
        !branch.ok ||
        branch.value !== repo.defaultBranch ||
        !repo.verifiedOwner ||
        !repo.credentialProjectId ||
        !repo.gitToken ||
        !repo.authScheme ||
        repo.expiresAt === undefined ||
        !effectiveGitRepoUrlSchema.safeParse(repo.repoUrl).success
      )
        throw missingLinkedManifest();
      const [target] = await db
        .select(projectRepoSelection())
        .from(projects)
        .innerJoin(
          projectLinks,
          and(
            eq(projectLinks.targetProjectId, projects.id),
            eq(projectLinks.sourceProjectId, hostProject.id),
            eq(projectLinks.accountId, projects.accountId),
          ),
        )
        .where(
          and(
            eq(projects.id, repo.credentialProjectId),
            eq(projects.accountId, hostProject.accountId),
          ),
        );
      if (!target) throw missingLinkedManifest();
      const selection = await readFrozenLinkedTarget(db, target, repo);
      if (!selection) throw missingLinkedManifest();
      const captured = { ...repo, expiresAt: repo.expiresAt ? new Date(repo.expiresAt) : null };
      if (repo.remoteCredential) {
        if (selection.kind !== "pinned") throw missingLinkedManifest();
        const original = restoreExecutionFetchCredential(
          selection,
          repo.remoteCredential,
          repo.gitToken,
          repo.repoUrl,
        );
        if (
          original.authScheme !== repo.authScheme ||
          original.expiresAt?.toISOString() !== captured.expiresAt?.toISOString()
        )
          throw missingLinkedManifest();
      } else if (
        selection.kind === "pinned" &&
        !bindingMatches(repo.gitToken.bind, gitTokenBinding(repo.repoUrl))
      ) {
        throw missingLinkedManifest();
      }
      return { captured, target, selection, owner: repo.verifiedOwner };
    }),
  );
  if (
    resolved.some(
      ({ captured, selection }) => selection.kind === "pinned" && !captured.remoteCredential,
    )
  )
    await assertAcceptedLegacyLinkedManifest(db, acceptedEffectIds, manifest);
  if (
    credentialUse &&
    (resolved.some(({ selection }) => selection.kind === "pinned") ||
      credentialUse.expiries.some(({ remote }) => remote?.linkedBranch !== undefined))
  ) {
    return restoreLinkedSpawnCredentials(
      db,
      hostProject.id,
      resolved.map(({ captured }) => captured),
      credentialUse.expiries,
      credentialUse.renewRepo,
    );
  }
  if (!prepareCredentials) return resolved.map(({ captured }) => captured);
  return Promise.all(
    resolved.map(async ({ captured, target, selection, owner }) => {
      if (selection.kind === "pinned") {
        const credential = await prepareExecutionFetchCredential(
          db,
          selection,
          actor,
          captured.repoUrl,
        );
        return {
          ...captured,
          gitToken: credential.envelope,
          authScheme: credential.authScheme,
          expiresAt: credential.expiresAt,
          coverageFence: null,
          remoteCredential: credential.witness,
        };
      }
      const credential = await resolveGitCredential(db, {
        projectId: target.id,
        op: "fetch",
        actor: actor ?? null,
      });
      await verifyGitTransportOwner(db, {
        accountId: target.accountId,
        provider: owner.provider,
        repoUrl: captured.repoUrl,
        forgeRepoId: owner.repositoryId,
        credential,
      });
      return {
        ...captured,
        gitToken: credential.envelope,
        authScheme: credential.authScheme,
        expiresAt: credential.expiresAt,
        coverageFence: credential.coverageFence,
      };
    }),
  );
}

/** Refresh one attributed expired envelope without changing frozen checkout identities. */
export async function refreshFrozenLinkedRepoCredentials(
  db: AppDb,
  repos: readonly LinkedRepoWorkspace[],
  expiredRepo: string,
): Promise<LinkedRepoWorkspace[]> {
  let matched = 0;
  const refreshed: LinkedRepoWorkspace[] = [];
  for (const repo of repos) {
    if (credentialRepoIdentity(repo.repoUrl) !== expiredRepo) {
      refreshed.push(repo);
      continue;
    }
    matched++;
    if (!repo.credentialProjectId || !repo.verifiedOwner)
      throw new Error("Frozen checkout credential owner is missing");
    const [target] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, repo.credentialProjectId));
    const selection = target && (await readFrozenLinkedTarget(db, target, repo));
    if (!target || !selection) throw new Error("Frozen checkout repository changed");
    if (selection.kind === "pinned") {
      if (!repo.remoteCredential || !repo.gitToken) throw missingLinkedManifest();
      const original = restoreExecutionFetchCredential(
        selection,
        repo.remoteCredential,
        repo.gitToken,
        repo.repoUrl,
      );
      const refreshedCredential = await renewExecutionFetchCredential(db, selection, original);
      refreshed.push({
        ...repo,
        gitToken: refreshedCredential.envelope,
        authScheme: refreshedCredential.authScheme,
        expiresAt: refreshedCredential.expiresAt,
        remoteCredential: refreshedCredential.witness,
      });
      continue;
    }
    const credential = await resolveGitCredential(db, {
      projectId: repo.credentialProjectId,
      op: "fetch",
      actor: null,
      fresh: true,
    });
    await verifyGitTransportOwner(db, {
      accountId: target.accountId,
      provider: repo.verifiedOwner.provider,
      repoUrl: repo.repoUrl,
      forgeRepoId: repo.verifiedOwner.repositoryId,
      credential,
    });
    refreshed.push({
      ...repo,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      coverageFence: credential.coverageFence,
      expiresAt: credential.expiresAt,
    });
  }
  if (matched !== 1) throw new Error("Expired frozen checkout owner is not unique");
  return refreshed;
}

/**
 * The `[linked repositories]` prompt block, or `""` when there are none.
 *
 * Token-free by construction: it reads only the fields it prints. Paths are
 * relative because the manager's absolute workspace path is a runtime detail
 * the control plane does not know at prompt-render time (the spawn has not
 * happened yet), and relative is what the agent types anyway.
 */
export function formatLinkedRepoPromptBlock(repos: readonly LinkedRepoWorkspace[]): string {
  if (repos.length === 0) return "";
  const lines = repos.map(
    (r) => `- ./${r.dirName} — project ${r.dirName}, ${r.repoUrl}, branch ${r.defaultBranch}`,
  );
  return [
    "[linked repositories]",
    "Projects linked to this one are checked out in your working directory, read-only:",
    ...lines,
    "",
    "Each is a detached-HEAD checkout refreshed when you start, for reading code — " +
      "not a place to commit, branch or push. Code work belongs in a task on the project that owns the repo.",
  ].join("\n");
}
