import { mergeCiHeadDemand } from "./ci-demand";
import { recaptureCiHeadTasks } from "./ci-handoff";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { armPrReconcile } from "@/server/engine/pr-reconcile";
import { ingestPushInTransaction } from "@/server/integrations/forge/push-state";
import * as handlers from "./artifact-state";
import { projectStateSubjectConnectionKey, reserveStateFactSubject } from "../routing/subject-lock";
import { lockRoutingDelivery } from "../routing/settlement";
import {
  accountIntegrationProjects,
  accountIntegrations,
  events,
  projects,
} from "@/server/db/schema";
import { type RepoProject, connectionProjectSelection } from "@/server/engine/repo";
import { resolveProjectConnections, resolveProjectRepositoryId } from "@/server/git/connection";
import type { ProjectWebhookCore } from "@/server/git/project-webhook-dispatch";
import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import type { Tx } from "@/server/task-state/tx";
import { asc, getColumns, inArray } from "drizzle-orm";
import { z } from "zod";
import type { InboxOccurrence, IntegrationProvider } from "../routing/registry";
import {
  eligibleForgeProjects,
  matchesFrozenSecret,
  matchesFrozenRepo,
  matchesFrozenInstallation,
  matchesConnection,
} from "./authority";
import {
  forgePayloadSchema,
  forgeStateFactSubjectKey,
  type ForgeCoreStatePayload,
  type ForgeFrozenAuthority,
} from "./contracts";
import { inboxForgeAuthority } from "./sender";
import type { WebhookCoreResult } from "./state-result";
import { armForgeTagConfirmationInTransaction } from "./tag-confirmation";

async function lockStateInstallations(tx: Tx, authorities: ForgeFrozenAuthority[]) {
  const sources = [
    ...new Set(
      authorities.flatMap((authority) =>
        authority.config.via === "installation" ? [authority.config.integrationId] : [],
      ),
    ),
  ].sort();
  const sourceRows = sources.length
    ? await tx
        .select({
          id: accountIntegrations.id,
          accountId: accountIntegrations.accountId,
          provider: accountIntegrations.provider,
          disabledAt: accountIntegrations.disabledAt,
          lifecycleRevision: accountIntegrations.lifecycleRevision,
          accessRevision: accountIntegrations.accessRevision,
          accessMode: accountIntegrations.accessMode,
        })
        .from(accountIntegrations)
        .where(inArray(accountIntegrations.id, sources))
        .orderBy(asc(accountIntegrations.id))
        .for("share")
    : [];
  const installations = new Map(
    sourceRows.map((row) => [row.id, { ...row, grants: new Set<string>() }]),
  );
  if (sources.length) {
    const rows = await tx
      .select({
        source: accountIntegrationProjects.accountIntegrationId,
        project: accountIntegrationProjects.projectId,
        account: accountIntegrationProjects.accountId,
      })
      .from(accountIntegrationProjects)
      .where(inArray(accountIntegrationProjects.accountIntegrationId, sources))
      .orderBy(
        asc(accountIntegrationProjects.accountIntegrationId),
        asc(accountIntegrationProjects.projectId),
      )
      .for("share");
    for (const row of rows) {
      const installation = installations.get(row.source);
      if (installation && row.account === installation.accountId)
        installation.grants.add(row.project);
    }
  }
  return installations;
}

/** Source → grants → every project → secret fences, including a separately selected delivery source. */
export async function lockForgeStateAuthorities(tx: Tx, authorities: ForgeFrozenAuthority[]) {
  const installations = await lockStateInstallations(tx, authorities);
  const eligibleIds: string[] = [];
  for (const authority of authorities)
    eligibleIds.push(...(await eligibleForgeProjects(tx, authority)));
  const ids = [...new Set(eligibleIds)].sort();
  if (!ids.length) return [];
  const locked = await tx
    .select({ ...getColumns(projects), ...connectionProjectSelection() })
    .from(projects)
    .where(inArray(projects.id, ids))
    .orderBy(asc(projects.id))
    .for("no key update");
  const eligible = new Map<string, ForgeFrozenAuthority[]>();
  const ordered = [...authorities].sort((a, b) =>
    JSON.stringify(a.config).localeCompare(JSON.stringify(b.config)),
  );
  const secretProofs = new Map<string, boolean>();
  for (const authority of ordered) {
    const config = authority.config;
    const installation =
      config.via === "installation" ? installations.get(config.integrationId) : null;
    if (
      config.via === "installation" &&
      (!installation || !matchesFrozenInstallation(installation, authority))
    )
      continue;
    const candidates = locked.filter(
      (project) =>
        matchesFrozenRepo(project, authority) &&
        (config.via === "pat"
          ? config.projectId === project.id
          : installation?.accessMode === "all_projects" || installation?.grants.has(project.id)),
    );
    if (!candidates.length) continue;
    if (config.via === "pat" || authority.provider === "gitlab") {
      const key = JSON.stringify([
        authority.accountId,
        config,
        authority.secretId,
        authority.secretUpdatedAt,
      ]);
      let matches = secretProofs.get(key);
      if (matches === undefined) {
        matches = await matchesFrozenSecret(tx, authority, true);
        secretProofs.set(key, matches);
      }
      if (!matches) continue;
    }
    for (const project of candidates) {
      const current = eligible.get(project.id);
      if (current) current.push(authority);
      else eligible.set(project.id, [authority]);
    }
  }
  // Other installations are not fenced. Read their competing coverage and checkout
  // blockers together, after acquiring every applicable secret fence.
  const candidates = locked.filter((project) => eligible.has(project.id));
  const connections = await resolveProjectConnections(tx, candidates);
  return candidates.flatMap((project, index) => {
    const connection = connections[index];
    if (!connection?.ready) return [];
    const id = project.forgeRepoId ?? connection.forgeRepoId;
    if (
      !eligible
        .get(project.id)
        ?.some(
          (authority) =>
            matchesConnection(connection, authority.config, authority.provider) &&
            (authority.config.via === "pat" || id == null || id === authority.repository.id),
        )
    )
      return [];
    return [
      {
        ...project,
        connectionReady: connection.ready,
        effectiveForgeRepoId: id,
      },
    ];
  });
}

export function lockForgeStateProjects(tx: Tx, authority: ForgeFrozenAuthority) {
  return lockForgeStateAuthorities(tx, [authority]);
}

/** Freeze-driven jobs require an immutable id from current metadata or selected coverage. */
export async function lockForgeProjectConnection(
  tx: Tx,
  authority: ForgeFrozenAuthority,
  projectId: string,
) {
  const project = (await lockForgeStateProjects(tx, authority)).find((row) => row.id === projectId);
  if (!project) return null;
  return (await resolveProjectRepositoryId(tx, project)) === authority.repository.id
    ? project
    : null;
}

/** Aggregate demand follows the same already-held source/project fences as core state. */
/** Whole-pipeline completions; job and commit-status hooks keep the trailing debounce. */
const PIPELINE_TERMINAL_EVENTS = new Set(["Pipeline Hook", "workflow_run", "check_suite"]);
export async function mergeForgeCiDemandInTransaction(
  tx: Tx,
  input: {
    inbox: InboxOccurrence;
    authority: ForgeFrozenAuthority;
    payload: ForgeCoreStatePayload;
    projectIds: string[];
  },
): Promise<void> {
  const ci = input.payload.ci;
  if (!ci) return;
  const sha = ci.sourceSha ?? ci.headSha ?? ci.pipelineSha;
  if (!sha) return;
  await mergeCiHeadDemand(tx, {
    authority: input.authority,
    sha,
    projectIds: input.projectIds,
    prNumber: ci.mergeRequestIid,
    pipelineSha: ci.pipelineSha,
    branch: ci.branch,
    terminal: ci.terminal,
    settled: Boolean(ci.terminal) && PIPELINE_TERMINAL_EVENTS.has(input.payload.event),
  });
  // The cores staged their frames before this demand existed.
  if (/^[a-f0-9]{40}$/i.test(sha))
    await recaptureCiHeadTasks(tx, {
      accountId: input.authority.accountId,
      provider: input.authority.provider,
      host: input.authority.repository.host,
      forgeRepoId: input.authority.repository.id,
      headSha: sha,
    });
}

/** Apply and settle share one transaction; replay is fenced by both delivery and per-project semantics. */
export const applyForgeStateFact: NonNullable<IntegrationProvider["applyStateFact"]> = async (
  tx,
  { inbox, delivery },
) => {
  const payload = forgePayloadSchema.safeParse(inbox.payload),
    authority = inboxForgeAuthority(inbox);
  if (
    !payload.success ||
    !authority ||
    !inbox.actor.machine ||
    inbox.eventClass !== "provider_state_fact" ||
    delivery.status === "settled"
  )
    return { decision: "ignored", reason: "invalid_state_fact" };
  const value = payload.data;
  if (
    value.repository.host !== authority.repository.host ||
    value.repository.id !== authority.repository.id
  )
    return { decision: "ignored", reason: "invalid_state_fact" };
  const eligible = await lockForgeStateProjects(tx, authority);
  if (!eligible.length) return { decision: "ignored", reason: "connection_inactive" };
  const result = emptyWebhookCoreResult();
  if (value.kind === "state") {
    if (
      value.ci &&
      (value.ci.host !== authority.repository.host || value.ci.repoId !== authority.repository.id)
    )
      return { decision: "ignored", reason: "invalid_state_fact" };
    await lockRoutingDelivery(tx, delivery);
    const appliedProjectIds: string[] = [];
    for (const project of eligible) {
      if (
        value.eventKey &&
        !(await reserveStateFactSubject(tx, {
          accountId: inbox.accountId,
          provider: inbox.provider,
          connectionKey: projectStateSubjectConnectionKey(project.id),
          subjectKey: forgeStateFactSubjectKey(value.repository, value.eventKey),
          deliveryId: delivery.id,
        }))
      )
        continue;
      appliedProjectIds.push(project.id);
      for (const core of value.cores) {
        const next = await applyStateCore(tx, project, core);
        result.publications.events.push(...next.publications.events);
        result.publications.taskIds.push(...next.publications.taskIds);
        result.effectIds.push(...next.effectIds);
        if (next.publications.terminalResults.length)
          throw new Error("Unexpected transaction-only forge terminal publication");
      }
    }
    if (value.ci && appliedProjectIds.length)
      await mergeForgeCiDemandInTransaction(tx, {
        inbox,
        authority,
        payload: value,
        projectIds: appliedProjectIds,
      });
  } else if (value.kind === "tag") {
    await armForgeTagConfirmationInTransaction(tx, { inbox, authority });
  }
  return {
    decision: "action",
    reason: "state_fact_recorded",
    postCommit: [
      {
        eventIds: result.publications.events.map((event) => event.id),
        taskIds: [...new Set(result.publications.taskIds)],
        effectIds: [...new Set(result.effectIds)],
      },
    ],
  };
};
const publicationSchema = z.strictObject({
  eventIds: z.array(z.string()),
  taskIds: z.array(z.string()),
  effectIds: z.array(z.string()),
});
export const runForgeStateFactPostCommit: NonNullable<
  IntegrationProvider["runStateFactPostCommit"]
> = async (db, descriptors) => {
  for (const descriptor of descriptors) {
    const publication = publicationSchema.parse(descriptor),
      result = emptyWebhookCoreResult();
    if (publication.eventIds.length) {
      const rows = await db.select().from(events).where(inArray(events.id, publication.eventIds));
      const byId = new Map(rows.map((event) => [event.id, event]));
      result.publications.events = publication.eventIds.flatMap((id) => byId.get(id) ?? []);
    }
    result.publications.taskIds = publication.taskIds;
    result.effectIds = publication.effectIds;
    await publishProjectWebhookResult(db, result);
  }
};

async function applyStateCore(
  tx: Tx,
  project: RepoProject,
  core: ProjectWebhookCore,
): Promise<WebhookCoreResult> {
  switch (core.kind) {
    case "pr":
      return armPrReconcile(tx, project, core.payload);
    case "check_started":
      return handlers.handleCheckStartedInTransaction(tx, project, core.payload);
    case "check_cleared":
      return handlers.handleCheckClearedInTransaction(tx, project, core.payload);
    case "github_progress":
      return handlers.handleGithubProgressInTransaction(tx, project, core.payload);
    case "gitlab_progress":
      return handlers.handleGitlabProgressInTransaction(tx, project, core.payload);
    case "ci_completed":
      return handlers.handleCheckCompletedInTransaction(tx, project, core.payload);
    case "push":
      return ingestPushInTransaction(tx, project, core.payload.branch);
  }
}

// Staged repository observations do not use the scalar state worker above.
export {
  cancelStagedForgeRepositoryFactsForDeletion,
  handoffStagedForgeRepositoryFact,
  hasPendingForgeRepositoryFacts,
  stagedForgeFactMatchesTaskPin,
  stageForgeRepositoryFact,
} from "./staged-repository-facts";
