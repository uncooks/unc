import { authorizePrompt } from "./prompt";
import { isStagedForgeDelivery } from "../routing/delivery-lane";
import { verifiedReply, lockReplyAttachments } from "./reply-authority";
import {
  checkFrozenForgeDestination,
  forgeTaskPinMatches,
  frozenForgeDestination,
  remoteRoutingEvidence,
} from "./remote-routing";
import { forgeRoutingEvidenceSchema } from "./remote-ingress-contracts";
import { tasks } from "@/server/db/schema";
import { applicableForgeAutomation } from "@/lib/forge-automation";
import { readNormalWorkProjectOwner } from "@/server/db/normal-work-authority";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { isDeepStrictEqual } from "node:util";
import { verifyForgeSendEvidence } from "./send-evidence";
import { checkForgeRemotePublication } from "./remote-publication";
import type { JsonValue } from "@/lib/json-value";
import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  accountIntegrationProjects,
  projects,
  secrets,
  projectSubscriptions,
} from "@/server/db/schema";
import { SECRET_NAMES } from "@/server/kbs/secrets-store";
import {
  selectProjectConnections,
  resolveProjectRepositoryId,
  type ProjectConnectionSelection,
  type ConnectionProjectInput,
} from "@/server/git/connection";
import { canonicalRepoUrl } from "@/server/git/repo-url";
import { connectionProjectSelection } from "@/server/engine/repo";
import type { Tx } from "@/server/task-state/tx";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import {
  mintSendAuthorityProof,
  type AuthorityKindSpec,
  type AdmissionProjectFence,
  type RoutingSubscription,
  type NormalizedOccurrence,
  type OutboundDestinationInput,
} from "../routing/registry";
import {
  forgeSubscriptionConfigSchema,
  forgeRemoteSubscriptionConfigSchema,
  forgeSubscriptionConnection,
  forgeHostSchema,
  forgeAuthorityKind,
  forgeConnectionKey,
  forgeSendCoordinatesSchema,
  forgeFrozenAuthoritySchema,
  forgePayloadSchema,
  forgeRepositorySchema,
  type ForgeIdentityPromptOrigin,
  type ForgeAuthorityConfig,
  type ForgeFrozenAuthority,
  type ForgeProvider,
  type ForgeRepository,
  type ForgeRoutingAuthority,
} from "./contracts";

type Reader = AppDb | Tx;

function sameRepo(
  url: string | null,
  repository: ForgeRepository,
  provider: ForgeProvider,
): boolean {
  if (!url) return false;
  try {
    const normalized = new URL(canonicalRepoUrl(url));
    const frozen = new URL(canonicalRepoUrl(repository.url));
    const path = (value: string) => value.replace(/\/+$/, "").replace(/\.git$/i, "");
    const a = path(normalized.pathname),
      b = path(frozen.pathname);
    return (
      normalized.host === repository.host &&
      frozen.host === repository.host &&
      (provider === "github" ? a.toLowerCase() === b.toLowerCase() : a === b) &&
      path(`/${repository.fullPath}`) === b
    );
  } catch {
    return false;
  }
}
export function matchesFrozenInstallation(
  installation: Pick<
    typeof accountIntegrations.$inferSelect,
    "provider" | "accountId" | "disabledAt" | "lifecycleRevision" | "accessRevision"
  >,
  authority: ForgeFrozenAuthority,
) {
  return (
    installation.accountId === authority.accountId &&
    installation.provider === (authority.provider === "github" ? "github_app" : "gitlab_bot") &&
    !installation.disabledAt &&
    installation.lifecycleRevision === authority.lifecycleRevision &&
    installation.accessRevision === authority.accessRevision
  );
}

export function matchesFrozenRepo(project: ConnectionProjectInput, frozen: ForgeFrozenAuthority) {
  return (
    project.accountId === frozen.accountId &&
    project.gitProvider === frozen.provider &&
    sameRepo(project.repoUrl, frozen.repository, frozen.provider) &&
    (project.forgeRepoId === null || project.forgeRepoId === frozen.repository.id)
  );
}

/** Coverage selection is independent of checkout blockers such as signing-key readiness. */
export function matchesConnection(
  connection: ProjectConnectionSelection | null,
  config: ForgeAuthorityConfig,
  provider: ForgeProvider,
): boolean {
  return Boolean(
    connection?.kind &&
    (config.via === "pat"
      ? connection.kind === "pat"
      : connection.kind === (provider === "github" ? "github_app" : "gitlab_bot") &&
        connection.integrationId === config.integrationId),
  );
}
async function readSecret(
  db: Reader,
  frozen: Pick<ForgeFrozenAuthority, "accountId" | "provider" | "config">,
  lock: boolean,
) {
  const config = frozen.config;
  if (config.via === "installation" && frozen.provider === "github") return null;
  const query = db
    .select({ id: secrets.id, updatedAt: secrets.updatedAt })
    .from(secrets)
    .where(
      and(
        eq(secrets.accountId, frozen.accountId),
        eq(secrets.scope, config.via === "pat" ? "project" : "account"),
        eq(secrets.scopeId, config.via === "pat" ? config.projectId : config.integrationId),
        eq(
          secrets.name,
          config.via === "pat" ? SECRET_NAMES.gitToken : SECRET_NAMES.gitlabBotToken,
        ),
      ),
    )
    .limit(1);
  return (await (lock ? query.for("share") : query))[0] ?? null;
}

export async function matchesFrozenSecret(db: Reader, frozen: ForgeFrozenAuthority, lock: boolean) {
  if (frozen.config.via === "installation" && frozen.provider === "github") return true;
  const secret = await readSecret(db, frozen, lock);
  return (
    !!secret &&
    secret.id === frozen.secretId &&
    secret.updatedAt.toISOString() === frozen.secretUpdatedAt
  );
}

/** Project metadata and the selected connection's coverage jointly identify a bound repository. */
export async function freezeForgeProjectConnection(
  db: Reader,
  project: ConnectionProjectInput,
): Promise<ForgeFrozenAuthority | null> {
  if (!project.repoUrl || !project.gitProvider) return null;
  const id = await resolveProjectRepositoryId(db, project);
  if (!id) return null;
  const url = new URL(canonicalRepoUrl(project.repoUrl));
  return freezeForgeConnection(db, {
    accountId: project.accountId,
    projectId: project.id,
    provider: project.gitProvider,
    repository: {
      host: url.host,
      id,
      url: project.repoUrl,
      fullPath: url.pathname.replace(/^\//, "").replace(/\.git$/, ""),
    },
  });
}

/** Local snapshot only. Call before provider I/O, then revalidate it under the source fence. */
export async function freezeForgeConnection(
  db: Reader,
  input: {
    accountId: string;
    projectId: string;
    provider: ForgeProvider;
    repository: ForgeRepository;
    config?: ForgeAuthorityConfig;
  },
): Promise<ForgeFrozenAuthority | null> {
  if (!forgeRepositorySchema.safeParse(input.repository).success) return null;
  const [project] = await db
    .select(connectionProjectSelection())
    .from(projects)
    .where(
      and(
        eq(projects.id, input.projectId),
        eq(projects.accountId, input.accountId),
        eq(projects.gitProvider, input.provider),
      ),
    )
    .limit(1);
  if (
    !project ||
    !sameRepo(project.repoUrl, input.repository, input.provider) ||
    (project.forgeRepoId !== null && project.forgeRepoId !== input.repository.id)
  )
    return null;
  const [connection] = await selectProjectConnections(db, [project]);
  if (
    !connection?.kind ||
    (connection.forgeRepoId !== null && connection.forgeRepoId !== input.repository.id)
  )
    return null;
  const config: ForgeAuthorityConfig =
    input.config ??
    (connection.integrationId
      ? { via: "installation", integrationId: connection.integrationId }
      : { via: "pat", projectId: project.id });
  if (
    (config.via === "pat" && config.projectId !== project.id) ||
    !matchesConnection(connection, config, input.provider)
  )
    return null;
  const secret = await readSecret(db, { ...input, config }, false);
  if ((config.via === "pat" || input.provider === "gitlab") && !secret) return null;
  return {
    provider: input.provider,
    accountId: input.accountId,
    config,
    repository: input.repository,
    lifecycleRevision: connection.fence?.lifecycleRevision ?? null,
    accessRevision: connection.fence?.accessRevision ?? null,
    secretId: secret?.id ?? null,
    secretUpdatedAt: secret?.updatedAt.toISOString() ?? null,
  };
}

function readForgeProjectOwner(
  db: Reader,
  projectId: string,
  predicate: SQL | undefined,
  nonWaiting: boolean,
  limitOne = false,
) {
  return readNormalWorkProjectOwner(db, projectId, async (takeLock) => {
    const base = db.select(connectionProjectSelection()).from(projects).where(predicate);
    const query = limitOne ? base.limit(1) : base;
    if (!takeLock) return query;
    if (!nonWaiting) return query.for("share");
    return acquireRowLocks(db, {
      site: "forge project owner",
      ids: [projectId],
      lock: () => query.for("share", { skipLocked: true }),
      idOf: (row) => row.id,
      existing: async (_, tx) =>
        (await tx.select({ id: projects.id }).from(projects).where(predicate)).map((row) => row.id),
    });
  });
}

/** Installation → grants (sorted) → projects (sorted); PAT project → secret. No provider I/O. */
async function prepareForgeProjects(
  db: Reader,
  frozen: ForgeFrozenAuthority,
  mode: "discover" | "read" | "lock",
  projectId?: string,
  projectFence?: AdmissionProjectFence,
  options: Readonly<{ nonWaiting?: true }> = {},
): Promise<(additionalProjectIds?: readonly string[]) => Promise<string[]>> {
  const lock = mode === "lock";
  const { config } = frozen;
  if (config.via === "installation") {
    const query = db
      .select()
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, config.integrationId),
          eq(accountIntegrations.accountId, frozen.accountId),
          eq(
            accountIntegrations.provider,
            frozen.provider === "github" ? "github_app" : "gitlab_bot",
          ),
        ),
      )
      .limit(1);
    const [installation] = await (lock ? query.for("share") : query);
    if (!installation || !matchesFrozenInstallation(installation, frozen))
      return () => Promise.resolve([]);
    const grants = db
      .select({ id: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, installation.id),
          eq(accountIntegrationProjects.accountId, frozen.accountId),
          projectId ? eq(accountIntegrationProjects.projectId, projectId) : undefined,
        ),
      )
      .orderBy(asc(accountIntegrationProjects.projectId));
    const granted = new Set((await (lock ? grants.for("share") : grants)).map((row) => row.id));
    return async (additionalProjectIds = []) => {
      const queryProjects = db
        .select(connectionProjectSelection())
        .from(projects)
        .where(
          and(
            eq(projects.accountId, frozen.accountId),
            eq(projects.gitProvider, frozen.provider),
            projectId ? eq(projects.id, projectId) : undefined,
          ),
        )
        .orderBy(asc(projects.id));
      const candidates = (await queryProjects).filter(
        (project) =>
          (installation.accessMode === "all_projects" || granted.has(project.id)) &&
          matchesFrozenRepo(project, frozen),
      );
      const ids = candidates.map((project) => project.id);
      if (mode === "discover") return ids;
      if (lock) {
        const lockIds = [...new Set([...ids, ...additionalProjectIds])].sort();
        if (projectFence) projectFence.assertHeld(db, lockIds);
        else
          for (const id of lockIds)
            await readForgeProjectOwner(db, id, eq(projects.id, id), options.nonWaiting === true);
      }
      const refreshed = lock
        ? await db
            .select(connectionProjectSelection())
            .from(projects)
            .where(
              and(
                eq(projects.accountId, frozen.accountId),
                eq(projects.gitProvider, frozen.provider),
                projectId ? eq(projects.id, projectId) : undefined,
              ),
            )
            .orderBy(asc(projects.id))
        : candidates;
      const eligible = refreshed.filter(
        (project) =>
          candidates.some((candidate) => candidate.id === project.id) &&
          matchesFrozenRepo(project, frozen),
      );
      const connections = await selectProjectConnections(db, eligible);
      if (!(await matchesFrozenSecret(db, frozen, lock))) return [];
      return eligible
        .filter((project, index) => {
          const connection = connections[index];
          const id = project.forgeRepoId ?? connection?.forgeRepoId;
          return (
            matchesConnection(connection ?? null, config, frozen.provider) &&
            (id == null || id === frozen.repository.id)
          );
        })
        .map((project) => project.id);
    };
  }
  return async (additionalProjectIds = []) => {
    if (mode === "discover") return [config.projectId];
    projectFence?.assertHeld(db, [config.projectId, ...additionalProjectIds]);
    if (lock && additionalProjectIds.length > 0)
      for (const id of [...new Set([config.projectId, ...additionalProjectIds])].sort())
        await readForgeProjectOwner(db, id, eq(projects.id, id), options.nonWaiting === true);
    const predicate = and(
      eq(projects.id, config.projectId),
      eq(projects.accountId, frozen.accountId),
      eq(projects.gitProvider, frozen.provider),
    );
    const query = db.select(connectionProjectSelection()).from(projects).where(predicate).limit(1);
    const [project] = await (lock
      ? readForgeProjectOwner(db, config.projectId, predicate, options.nonWaiting === true, true)
      : query);
    if (
      !project ||
      !matchesFrozenRepo(project, frozen) ||
      !(await matchesFrozenSecret(db, frozen, lock))
    )
      return [];
    const [connection] = await selectProjectConnections(db, [project]);
    return matchesConnection(connection ?? null, config, frozen.provider) ? [project.id] : [];
  };
}

/** Retain installation/grant authority before runtime admission; finish on this exact transaction. */
export async function prepareForgeConnectionFence(
  tx: Tx,
  frozen: ForgeFrozenAuthority,
  projectId?: string,
  options: Readonly<{ nonWaiting?: true }> = {},
): Promise<(additionalProjectIds?: readonly string[]) => Promise<boolean>> {
  const complete = await prepareForgeProjects(tx, frozen, "lock", projectId, undefined, options);
  return async (additionalProjectIds) => {
    const ids = await complete(additionalProjectIds);
    return projectId ? ids.includes(projectId) : ids.length > 0;
  };
}

/** Include every row that locked revalidation may visit, before connection selection. */
export async function forgeIngressProjectCandidates(tx: Tx, frozen: ForgeFrozenAuthority) {
  return (await prepareForgeProjects(tx, frozen, "discover"))();
}

/** Installation → grants (sorted) → projects (sorted) → credentials. No provider I/O. */
export async function eligibleForgeProjects(
  db: Reader,
  frozen: ForgeFrozenAuthority,
  lock = false,
  projectId?: string,
  projectFence?: AdmissionProjectFence,
): Promise<string[]> {
  return (
    await prepareForgeProjects(db, frozen, lock ? "lock" : "read", projectId, projectFence)
  )();
}

/** Returns false for a changed credential, grant, repository, coverage or selected connection. */
export async function revalidateForgeConnection(
  tx: Reader,
  frozen: ForgeFrozenAuthority,
  projectId?: string,
  lock = true,
  projectFence?: AdmissionProjectFence,
): Promise<boolean> {
  const ids = await eligibleForgeProjects(tx, frozen, lock, projectId, projectFence);
  return projectId ? ids.includes(projectId) : ids.length > 0;
}
/** Read after the credential/project fence when authorizing a locked destination. */
export async function hasForgeDestinationActivation(
  db: Reader,
  frozen: ForgeFrozenAuthority,
  projectId: string,
): Promise<boolean> {
  const [project] = await db
    .select({ forgeAutomation: projects.forgeAutomation })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, frozen.accountId)))
    .limit(1);
  return applicableForgeAutomation(project?.forgeAutomation ?? null, {
    provider: frozen.provider,
    connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
    host: frozen.repository.host,
    repositoryId: frozen.repository.id,
  });
}

function occurrenceFrozen(
  provider: ForgeProvider,
  occurrence: NormalizedOccurrence,
): ForgeFrozenAuthority | null {
  const parsed = forgeFrozenAuthoritySchema.safeParse(occurrence.authorityEvidence);
  return parsed.success &&
    parsed.data.accountId === occurrence.accountId &&
    parsed.data.provider === provider &&
    occurrence.provider === provider &&
    forgeConnectionKey(provider, parsed.data.config) === occurrence.connectionKey
    ? parsed.data
    : null;
}

async function authorizeForgeSend(
  tx: Tx,
  provider: ForgeProvider,
  input: OutboundDestinationInput,
  evidence?: JsonValue,
) {
  const op = input.outboxRow;
  const destination = input.subject === "pre_task" ? input.destination : op.destination;
  if (
    op.accountId !== input.accountId ||
    destination.provider !== provider ||
    destination.connection.provider !== provider ||
    destination.connection.accountId !== input.accountId ||
    (op.subjectKind !== input.subject &&
      !(op.subjectKind === "connection_identity" && input.subject === "connection_user"))
  )
    return { refused: "destination_unauthorized" };
  if (input.subject === "connection_user") {
    if (!("identity_hold" in input.authorization)) return { refused: "destination_unauthorized" };
    if (
      op.op !== "identity_prompt" ||
      op.identityHoldId !== input.authorization.identity_hold ||
      op.recipientProviderUserId !== input.recipientProviderUserId ||
      op.originChannel !== input.originChannel ||
      op.taskId !== null ||
      op.projectId !== null ||
      op.channelId !== null ||
      op.deliveryId !== null ||
      !("op" in op.payload) ||
      op.payload.op !== "identity_prompt" ||
      op.payload.holdId !== input.authorization.identity_hold
    )
      return { refused: "destination_unauthorized" };
    const hold = await loadIdentityHoldOrigin(tx, input.authorization.identity_hold);
    if (
      !hold ||
      hold.connection.accountId !== input.accountId ||
      hold.connection.provider !== provider ||
      hold.connection.connectionKey !== input.connection.connectionKey ||
      destination.connection.connectionKey !== hold.connection.connectionKey ||
      hold.senderProviderUserId !== input.recipientProviderUserId ||
      hold.inbox.actor.machine ||
      hold.inbox.actor.isBot ||
      hold.inbox.accessTarget.kind !== forgeAuthorityKind(provider)
    )
      return { refused: "destination_unauthorized" };
    if (isStagedForgeDelivery(hold.inbox)) {
      const coordinates = await authorizePrompt(tx, op, input.purpose ?? "send", hold.inbox);
      if (!coordinates || !verifyForgeSendEvidence(input, coordinates, evidence))
        return { refused: "destination_unauthorized" };
      return mintSendAuthorityProof(tx, {
        ...input,
        outboxRow: { ...op, destination: { ...op.destination, coordinates } },
      });
    }
    const frozen = forgeFrozenAuthoritySchema.safeParse(hold.inbox.accessTarget.frozen);
    const origin = await resolveForgeIdentityPromptOrigin(tx, input.authorization.identity_hold);
    if (
      !origin ||
      input.connection.provider !== provider ||
      input.connection.accountId !== input.accountId ||
      !["identity_prompt", "connection_user"].includes(destination.kind) ||
      Object.keys(destination.coordinates).length !== 0 ||
      (input.originChannel !== null && input.originChannel !== hold.inbox.conversationKey)
    )
      return { refused: "destination_unauthorized" };
    if (
      !frozen.success ||
      frozen.data.accountId !== input.accountId ||
      frozen.data.provider !== provider ||
      forgeConnectionKey(provider, frozen.data.config) !== hold.connection.connectionKey ||
      !(await revalidateForgeConnection(tx, frozen.data))
    )
      return { refused: "destination_access_revoked" };
    if (!verifyForgeSendEvidence(input, origin.coordinates, evidence))
      return { refused: "send_evidence_stale" };
    return mintSendAuthorityProof(tx, input);
  }
  if (input.subject === "task_user" || input.subject === "provider_projection")
    return { refused: "destination_unauthorized" };
  const coordinates = forgeSendCoordinatesSchema.safeParse(destination.coordinates);
  if (
    !coordinates.success ||
    !["issue_comment", "pr_comment"].includes(destination.kind) ||
    (destination.kind === "issue_comment") !== (coordinates.data.targetKind === "issue") ||
    coordinates.data.connectionKey !== destination.connection.connectionKey ||
    coordinates.data.connectionKey !==
      forgeConnectionKey(provider, coordinates.data.authority.config) ||
    coordinates.data.authority.accountId !== input.accountId ||
    coordinates.data.authority.provider !== provider ||
    coordinates.data.host !== coordinates.data.authority.repository.host ||
    coordinates.data.repoId !== coordinates.data.authority.repository.id ||
    coordinates.data.repoPath !== coordinates.data.authority.repository.fullPath ||
    op.projectId !== input.projectId
  )
    return { refused: "destination_unauthorized" };
  if (
    input.subject === "task_channel" &&
    (input.channelRow.taskId !== op.taskId ||
      input.channelRow.id !== op.channelId ||
      input.channelRow.provider !== provider ||
      input.channelRow.kind !== destination.kind ||
      input.channelRow.logicalKey !== destination.logicalKey ||
      (input.channelRow.status === "closed" && input.purpose !== "reconcile") ||
      !isDeepStrictEqual(
        forgeSendCoordinatesSchema.safeParse(input.channelRow.coordinates).data,
        coordinates.data,
      ))
  )
    return { refused: "destination_unauthorized" };
  const revisions = forgeChannelRevisions(coordinates.data.authority);
  const actual = input.subject === "task_channel" ? input.channelRow : input;
  if (
    actual.accessRevision !== revisions.accessRevision ||
    actual.bindingRevision !== revisions.bindingRevision ||
    op.accessRevision !== revisions.accessRevision ||
    op.bindingRevision !== revisions.bindingRevision
  )
    return { refused: "destination_access_revoked" };
  if ("sourceAuthority" in coordinates.data) {
    if (
      input.subject !== "task_channel" ||
      op.op !== "post" ||
      op.actor?.kind !== "agent" ||
      !verifiedReply(input.channelRow, input.accountId, input.projectId) ||
      !(await lockReplyAttachments(tx, coordinates.data))
    )
      return { refused: "destination_access_revoked" };
  } else if (!(await revalidateForgeConnection(tx, coordinates.data.authority, input.projectId)))
    return { refused: "destination_access_revoked" };
  if (!verifyForgeSendEvidence(input, coordinates.data, evidence))
    return { refused: "send_evidence_stale" };
  return mintSendAuthorityProof(tx, input);
}

async function subscriptionMatchesRepository(
  tx: Reader,
  subscriptionId: string | undefined,
  frozen: ForgeFrozenAuthority,
  projectId: string,
): Promise<boolean> {
  if (!subscriptionId) return true;
  const [subscription] = await tx
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.id, subscriptionId))
    .limit(1);
  const config = forgeSubscriptionConfigSchema.safeParse(subscription?.authorityConfig);
  return (
    subscription?.projectId === projectId &&
    subscription.provider === frozen.provider &&
    subscription.connectionKey === forgeConnectionKey(frozen.provider, frozen.config) &&
    config.success &&
    config.data.repository.host === frozen.repository.host &&
    config.data.repository.id === frozen.repository.id
  );
}

async function readForgeSubscriptionInvalidReasons(
  db: AppDb,
  subscriptions: RoutingSubscription[],
  provider: ForgeProvider,
): Promise<Map<string, string | null>> {
  const configs = subscriptions.map((subscription) => ({
    subscription,
    config: forgeSubscriptionConfigSchema.safeParse(subscription.authorityConfig),
  }));
  const projectIds = [
    ...new Set(
      configs.filter((row) => row.config.success).map((row) => row.subscription.projectId),
    ),
  ];
  const projectRows = projectIds.length
    ? await db
        .select(connectionProjectSelection())
        .from(projects)
        .where(inArray(projects.id, projectIds))
    : [];
  const connections = await selectProjectConnections(db, projectRows);
  const current = new Map(
    projectRows.map((project, index) => [
      project.id,
      {
        project,
        connection: connections[index] ?? null,
        repositoryId: project.forgeRepoId ?? connections[index]?.forgeRepoId ?? null,
      },
    ]),
  );
  return new Map(
    configs.map(({ subscription, config }) => {
      if (!config.success) return [subscription.id, "Repository configuration is invalid"];
      const row = current.get(subscription.projectId);
      if (
        !row?.project.repoUrl ||
        row.repositoryId !== config.data.repository.id ||
        forgeHostSchema.parse(new URL(row.project.repoUrl).host) !== config.data.repository.host
      )
        return [
          subscription.id,
          "Repository changed — configure automation for the new repository",
        ];
      return [
        subscription.id,
        matchesConnection(row.connection, forgeSubscriptionConnection(config.data), provider)
          ? null
          : "Forge connection is no longer available",
      ];
    }),
  );
}

export function createForgeRepositoryAuthority(provider: ForgeProvider): AuthorityKindSpec {
  const kind = forgeAuthorityKind(provider);
  return {
    kind,
    async readSubscriptionInvalidReason(db, subscription) {
      return (
        (await readForgeSubscriptionInvalidReasons(db, [subscription], provider)).get(
          subscription.id,
        ) ?? null
      );
    },
    readSubscriptionInvalidReasons(db, subscriptions) {
      return readForgeSubscriptionInvalidReasons(db, subscriptions, provider);
    },
    configSchema: forgeRemoteSubscriptionConfigSchema,
    async listConnections(db, input) {
      const [project] = await db
        .select(connectionProjectSelection())
        .from(projects)
        .where(
          and(
            eq(projects.id, input.projectId),
            eq(projects.accountId, input.accountId),
            eq(projects.gitProvider, provider),
          ),
        )
        .limit(1);
      if (!project?.repoUrl) return [];
      const repositoryId = await resolveProjectRepositoryId(db, project);
      if (!repositoryId) return [];
      const [connection] = await selectProjectConnections(db, [project]);
      if (!connection?.kind) return [];
      const config: ForgeAuthorityConfig = connection.integrationId
        ? { via: "installation", integrationId: connection.integrationId }
        : { via: "pat", projectId: project.id };
      if (!matchesConnection(connection, config, provider)) return [];
      if (
        (config.via === "pat" || provider === "gitlab") &&
        !(await readSecret(db, { accountId: input.accountId, provider, config }, false))
      )
        return [];
      return [
        {
          key: forgeConnectionKey(provider, config),
          label: connection.label,
          provider,
          authorityConfig: project.repoUrl
            ? {
                ...config,
                repository: {
                  host: forgeHostSchema.parse(new URL(project.repoUrl).host),
                  id: repositoryId,
                },
              }
            : {},
        },
      ];
    },
    async admit(tx, { occurrence, accountId, projectFence }) {
      const frozen = occurrenceFrozen(provider, occurrence);
      return frozen?.accountId === accountId &&
        (await revalidateForgeConnection(tx, frozen, projectFence?.targetOnly, true, projectFence))
        ? { frozen }
        : { refused: "connection_changed" };
    },
    filterEligibleSubscriptions(_tx, { occurrence, subscriptions }) {
      const frozen = occurrenceFrozen(provider, occurrence);
      return Promise.resolve(
        frozen
          ? subscriptions
              .filter((subscription) => {
                const pin = forgeSubscriptionConfigSchema.safeParse(subscription.authorityConfig);
                return (
                  pin.success &&
                  pin.data.repository.host === frozen.repository.host &&
                  pin.data.repository.id === frozen.repository.id
                );
              })
              .map((subscription) => subscription.id)
          : [],
      );
    },
    async eligibleProjects(tx, input) {
      const frozen = occurrenceFrozen(provider, input.occurrence);
      return frozen
        ? eligibleForgeProjects(
            tx,
            frozen,
            input.lock,
            input.projectFence?.targetOnly,
            input.projectFence,
          )
        : { refused: "connection_changed" };
    },
    async lockForDestination(tx, input) {
      const remote = forgeRoutingEvidenceSchema.safeParse(input.frozen).data;
      if (remote)
        return remote.authority.provider === provider &&
          remote.authority.accountId === input.accountId
          ? checkFrozenForgeDestination(tx, remote, input, true)
          : { refused: "destination_access_revoked" };
      const parsed = forgeFrozenAuthoritySchema.safeParse(input.frozen);
      if (
        !parsed.success ||
        parsed.data.provider !== provider ||
        parsed.data.accountId !== input.accountId ||
        !(await revalidateForgeConnection(tx, parsed.data, input.projectId)) ||
        !(await subscriptionMatchesRepository(
          tx,
          input.subscriptionId,
          parsed.data,
          input.projectId,
        ))
      )
        return { refused: "destination_access_revoked" };
      return (await hasForgeDestinationActivation(tx, parsed.data, input.projectId))
        ? { ok: true }
        : { refused: "forge_automation_not_configured" };
    },
    async checkDestinationAccess(tx, input) {
      const remote = remoteRoutingEvidence(input);
      if (remote)
        return remote.authority.provider === provider && input.accessTarget.kind === kind
          ? checkFrozenForgeDestination(tx, remote, input)
          : { refused: "destination_access_revoked" };
      const parsed = forgeFrozenAuthoritySchema.safeParse(input.accessTarget.frozen);
      if (
        input.accessTarget.kind !== kind ||
        !parsed.success ||
        parsed.data.provider !== provider ||
        !(await revalidateForgeConnection(tx, parsed.data, input.projectId, false)) ||
        !(await subscriptionMatchesRepository(
          tx,
          input.subscriptionId,
          parsed.data,
          input.projectId,
        ))
      )
        return { refused: "destination_access_revoked" };
      return (await hasForgeDestinationActivation(tx, parsed.data, input.projectId))
        ? { ok: true }
        : { refused: "forge_automation_not_configured" };
    },
    async checkTaskReuse(tx, input) {
      const remote = remoteRoutingEvidence(input);
      if (!remote) return { ok: true };
      const destination = frozenForgeDestination(remote, input.task.projectId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.task.id));
      return task && destination && forgeTaskPinMatches(task, destination)
        ? { ok: true }
        : { refused: "destination_access_revoked" };
    },
    async validateSubscriptionConfig(tx, input) {
      const staged = checkForgeRemotePublication(tx, provider, input);
      if (staged) return staged;
      const config = forgeSubscriptionConfigSchema.safeParse(input.config);
      if (!config.success) return { refused: "invalid_authority_config" };
      const [repositoryProject] = await tx
        .select(connectionProjectSelection())
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      if (
        !repositoryProject?.repoUrl ||
        (await resolveProjectRepositoryId(tx, repositoryProject)) !== config.data.repository.id ||
        forgeHostSchema.parse(new URL(repositoryProject.repoUrl).host) !==
          config.data.repository.host
      )
        return { refused: "repository_identity_mismatch" };
      const key = forgeConnectionKey(provider, config.data);
      // Lock the installation before reading its grant/project selection.
      if (config.data.via === "installation") {
        await tx
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.id, config.data.integrationId),
              eq(accountIntegrations.accountId, input.accountId),
            ),
          )
          .for("share");
        await tx
          .select({ id: accountIntegrationProjects.projectId })
          .from(accountIntegrationProjects)
          .where(
            and(
              eq(accountIntegrationProjects.accountIntegrationId, config.data.integrationId),
              eq(accountIntegrationProjects.projectId, input.projectId),
            ),
          )
          .for("share");
      } else if (config.data.projectId !== input.projectId)
        return { refused: "connection_unbound" };
      await readNormalWorkProjectOwner(tx, input.projectId, async (takeLock) => {
        const query = tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)));
        return takeLock ? query.for("share") : query;
      });
      const options = (await this.listConnections?.(tx, input)) ?? [];
      if (
        !options.some((option) => {
          const live = forgeSubscriptionConfigSchema.safeParse(option.authorityConfig);
          return (
            option.key === key &&
            live.success &&
            live.data.repository.host === config.data.repository.host &&
            live.data.repository.id === config.data.repository.id
          );
        })
      )
        return { refused: "connection_unbound" };
      if (config.data.via === "pat" || provider === "gitlab") {
        if (
          !(await readSecret(
            tx,
            { accountId: input.accountId, provider, config: config.data },
            true,
          ))
        )
          return { refused: "connection_unbound" };
      }
      return { ok: true, normalized: config.data, connectionKey: key };
    },
    redactConfig(config) {
      return forgeRemoteSubscriptionConfigSchema.safeParse(config).data ?? {};
    },
    async testMatchAuthority(tx, input) {
      if (input.occurrence) {
        const { previewRemoteRouting } = await import("./remote-ingress");
        const remote = await previewRemoteRouting(tx, input.projectId, input.occurrence);
        if (remote) {
          if ("refused" in remote) return { refused: remote.refused };
          const config = forgeRemoteSubscriptionConfigSchema.safeParse(input.config).data;
          if (
            !config ||
            config.repository.host !== remote.authority.repository.host ||
            config.repository.id !== remote.authority.repository.id
          )
            return { refused: "repository_identity_mismatch" };
          return { ok: true, accessTarget: { kind, frozen: remote } };
        }
      }
      const config = forgeSubscriptionConfigSchema.safeParse(input.config);
      if (!config.success) return { refused: "invalid_authority_config" };
      const payload = forgePayloadSchema.safeParse(input.payload);
      if (!payload.success) return { refused: "invalid_sample_repository" };
      if (
        payload.data.repository.host !== config.data.repository.host ||
        payload.data.repository.id !== config.data.repository.id
      )
        return { refused: "repository_identity_mismatch" };
      const frozen = await freezeForgeConnection(tx, {
        accountId: input.accountId,
        projectId: input.projectId,
        provider,
        config: forgeSubscriptionConnection(config.data),
        repository: payload.data.repository,
      });
      return frozen
        ? { ok: true, accessTarget: { kind, frozen } }
        : { refused: "invalid_sample_repository" };
    },
    async acquireSendAuthority(tx, input, evidence) {
      return authorizeForgeSend(tx, provider, input, evidence);
    },
    fenceIdentity({ frozen }) {
      const remote = forgeRoutingEvidenceSchema.safeParse(frozen).data;
      if (remote) return forgeConnectionKey(provider, remote.authority.config);
      const value = forgeFrozenAuthoritySchema.parse(frozen);
      return forgeConnectionKey(provider, value.config);
    },
  };
}

/** Forge channels have no project_integrations binding; lifecycle is their binding fence. */
export function forgeChannelRevisions(frozen: ForgeRoutingAuthority) {
  const revisions = "mode" in frozen ? frozen.anchor : frozen;
  return { accessRevision: revisions.accessRevision, bindingRevision: revisions.lifecycleRevision };
}

/** Resolve the public conversation from the durable authenticated hold, not caller coordinates. */
export async function resolveForgeIdentityPromptOrigin(
  db: Reader,
  holdId: string,
): Promise<ForgeIdentityPromptOrigin | null> {
  const hold = await loadIdentityHoldOrigin(db, holdId);
  if (!hold || hold.inbox.actor.machine || hold.inbox.actor.isBot) return null;
  const frozen = forgeFrozenAuthoritySchema.safeParse(hold.inbox.accessTarget.frozen);
  const payload = forgePayloadSchema.safeParse(hold.inbox.payload);
  if (
    !frozen.success ||
    !payload.success ||
    !("target" in payload.data) ||
    hold.inbox.accessTarget.kind !== forgeAuthorityKind(frozen.data.provider) ||
    frozen.data.accountId !== hold.connection.accountId ||
    frozen.data.provider !== hold.connection.provider ||
    forgeConnectionKey(frozen.data.provider, frozen.data.config) !==
      hold.connection.connectionKey ||
    payload.data.repository.id !== frozen.data.repository.id ||
    !sameRepo(payload.data.repository.url, frozen.data.repository, frozen.data.provider)
  )
    return null;
  return {
    holdId,
    providerUserId: hold.senderProviderUserId,
    coordinates: {
      connectionKey: hold.connection.connectionKey,
      host: frozen.data.repository.host,
      repoId: frozen.data.repository.id,
      repoPath: frozen.data.repository.fullPath,
      targetKind: payload.data.target.kind,
      number: payload.data.target.number,
      confidential: payload.data.confidential,
      authority: frozen.data,
    },
  };
}
