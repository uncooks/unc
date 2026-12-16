import type { z } from "zod";
import { TRPCError } from "@trpc/server";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { createLoopInput, publishLoopInput } from "@/server/trpc/routers/loop-input";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import type { Tx } from "@/server/task-state/tx";
import {
  accountIntegrations,
  projectIntegrations,
  projectSubscriptions,
  projectLoops,
  projects,
} from "@/server/db/schema";
import {
  NormalWorkPreparationChangedError,
  prepareNormalWorkProjectParticipants,
  recheckNormalWorkProjectParticipants,
  recordNormalWorkProviderParticipant,
  withNormalWorkProviderPrefix,
  lockNormalWorkProjects,
  type NormalProjectRowLock,
} from "@/server/db/normal-work-authority";
import {
  lockAccountDeletionAuthority,
  lockAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import { withDbRetry, waitForDbRetryBackoff } from "@/server/db/retry";
import { isEligibleUncUser } from "./eligibility";
import {
  forgeConnectionKey,
  parseForgeConnectionKey,
  type ForgeRemoteAuthority,
} from "../forge/contracts";
import { freezeForgeConnection, revalidateForgeConnection } from "../forge/authority";
import {
  forgeRemoteRef,
  lockForgeRemoteTargets,
  revalidateForgeRemoteAuthority,
} from "../forge/remote-authority";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectRepositoryId } from "@/server/git/connection";
import {
  lockCheckedSlackBindingSettingsProjection,
  readSlackRoutingMetadataPolicy,
  lockSlackRoutingMetadataInstallationStorage,
} from "../slack/storage-projection";
import {
  getAuthorityKind,
  loopEventTypes,
  type ConnectionIdentity,
  type SeedTarget,
} from "./registry";

/** Every attempt starts a fresh root; participant drift never grows a held prefix. */
export async function withRoutingMetadataRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await withDbRetry(
      async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await run();
          } catch (error) {
            if (!(error instanceof NormalWorkPreparationChangedError) || attempt >= 3) throw error;
            await waitForDbRetryBackoff(25 * 2 ** attempt);
          }
        }
      },
      { extraRetryableCodes: new Set(["55P03"]) },
    );
  } catch (error) {
    if (error instanceof NormalWorkPreparationChangedError)
      throw new TRPCError({
        code: "CONFLICT",
        message: "busy, try again",
        cause: new LifecyclePolicyBusyError(),
      });
    throw error;
  }
}

async function readSlackSeedOwners(tx: Tx, connection: ConnectionIdentity, projectId: string) {
  const [installation] = await tx
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, connection.connectionKey),
        eq(accountIntegrations.accountId, connection.accountId),
      ),
    )
    .limit(1);
  const policy = await readSlackRoutingMetadataPolicy(tx, connection.connectionKey);
  const [binding] = await tx
    .select()
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, connection.connectionKey),
        eq(projectIntegrations.projectId, projectId),
      ),
    )
    .limit(1);
  return { installation, policy, binding };
}

interface PreparedLoop {
  head: typeof projectLoops.$inferSelect;
  subscription: typeof projectSubscriptions.$inferSelect;
}
const preparedLoops = new WeakMap<Tx, Map<string, PreparedLoop>>();
function pinLoop(tx: Tx, row: PreparedLoop): void {
  const pinned = preparedLoops.get(tx) ?? new Map<string, PreparedLoop>();
  pinned.set(row.head.id, structuredClone(row));
  preparedLoops.set(tx, pinned);
}
/** Run after the actual head/subscription owner acquisition, not just the project batch. */
export function recheckPreparedLoopMetadata(tx: Tx, row: PreparedLoop): void {
  const pinned = preparedLoops.get(tx)?.get(row.head.id);
  if (pinned && !isDeepStrictEqual(pinned, row)) throw new NormalWorkPreparationChangedError();
}

interface PreparedMetadataAuthority {
  projectId: string;
  provider: string;
  config: JsonObject;
}
const preparedAuthorities = new WeakMap<Tx, PreparedMetadataAuthority[]>();
function recordMetadataAuthority(tx: Tx, input: PreparedMetadataAuthority): void {
  const prepared = preparedAuthorities.get(tx) ?? [];
  prepared.push({
    projectId: input.projectId,
    provider: input.provider,
    config: structuredClone(input.config),
  });
  preparedAuthorities.set(tx, prepared);
}
/** Positive leaves consume only real root preparation, not neutral account/project reads. */
export function assertLoopMetadataPrepared(
  tx: Tx,
  projectId: string,
  trigger: { provider: string; authorityConfig: JsonObject },
): void {
  if (
    !preparedAuthorities
      .get(tx)
      ?.some(
        (prepared) =>
          prepared.projectId === projectId &&
          prepared.provider === trigger.provider &&
          isDeepStrictEqual(prepared.config, trigger.authorityConfig),
      )
  )
    throw new NormalWorkPreparationChangedError();
}

const preparedPrincipals = new WeakMap<Tx, Map<string, boolean>>();
async function lockMetadataPrincipal(
  tx: Tx,
  accountId: string,
  projectId: string,
  userId: string | null | undefined,
): Promise<void> {
  if (!userId) return;
  const eligible = await isEligibleUncUser(tx, { accountId, projectId, userId });
  const prepared = preparedPrincipals.get(tx) ?? new Map<string, boolean>();
  prepared.set(JSON.stringify([projectId, userId]), eligible);
  preparedPrincipals.set(tx, prepared);
}
/** The immutable authored user must already own the root's actual member SHARE lock. */
export function assertLoopPrincipalPrepared(
  tx: Tx,
  projectId: string,
  userId: string | null | undefined,
): void {
  if (!userId) return;
  const prepared = preparedPrincipals.get(tx)?.get(JSON.stringify([projectId, userId]));
  if (prepared === undefined) throw new NormalWorkPreparationChangedError();
  if (!prepared)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Run-as user ${userId} is not a member of the organization that owns project ${projectId}`,
    });
}

function discoverSeedPrincipal(target: SeedTarget): string | null {
  const provider = target.connection.provider;
  if (provider !== "github" && provider !== "gitlab") return null;
  return target.createdBy;
}

interface MetadataAuthority {
  accountId: string;
  projectId: string;
  subscriptionId: string;
  provider: string;
  authorityKind: string;
  config: JsonObject;
  runAsUserId?: string | null;
}

async function acquireMetadataAuthority(tx: Tx, input: MetadataAuthority): Promise<void> {
  // Subscription-owned webhook/schedule authorities have no earlier credential owner.
  if (
    input.provider !== "slack" &&
    input.provider !== "github" &&
    input.provider !== "gitlab" &&
    input.authorityKind !== "installation"
  )
    return;
  const result = await getAuthorityKind(input.authorityKind).validateSubscriptionConfig(tx, {
    ...input,
    stage: "publish",
    placeholderContext: { event: { type: "object" }, payload: { type: "object" } },
  });
  if ("refused" in result) throw new Error(result.refused);
}

async function prepareMetadataAuthority(
  tx: Tx,
  input: MetadataAuthority,
  recheck?: () => Promise<void>,
) {
  const slackConnection =
    input.provider === "slack" && typeof input.config.connectionId === "string"
      ? { accountId: input.accountId, provider: "slack", connectionKey: input.config.connectionId }
      : null;
  const slack = slackConnection
    ? await readSlackSeedOwners(tx, slackConnection, input.projectId)
    : null;
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  const participants = [
    input.projectId,
    ...(slack?.policy?.defaultProjectId ? [slack.policy.defaultProjectId] : []),
  ];
  await prepareNormalWorkProjectParticipants(tx, participants, [input.accountId], "nowait");
  recheckNormalWorkProjectParticipants(tx, async () => {
    const [currentProject] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!isDeepStrictEqual(project, currentProject)) throw new NormalWorkPreparationChangedError();
    if (
      slackConnection &&
      !isDeepStrictEqual(slack, await readSlackSeedOwners(tx, slackConnection, input.projectId))
    )
      throw new NormalWorkPreparationChangedError();
    await recheck?.();
  });
  await withNormalWorkProviderPrefix(tx, async () => {
    await acquireMetadataAuthority(tx, input);
    await lockMetadataPrincipal(tx, input.accountId, input.projectId, input.runAsUserId);
  });
  recordMetadataAuthority(tx, input);
}

/** Positive create root, before the order advisory, subscription or loop owners. */
export async function prepareLoopCreation(
  tx: Tx,
  raw: z.input<typeof createLoopInput>,
): Promise<void> {
  const input = createLoopInput.parse(raw);
  const [project] = await tx
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project) throw new Error("Project not found");
  const event = loopEventTypes(input.trigger.provider).find(
    (type) => type.type === input.trigger.eventTypes[0],
  );
  if (!event) throw new Error("Unknown event type");
  await prepareMetadataAuthority(tx, {
    accountId: project.accountId,
    projectId: input.projectId,
    subscriptionId: randomUUID(),
    provider: input.trigger.provider,
    authorityKind: event.authorityKind,
    config: input.trigger.authorityConfig,
    runAsUserId: input.runAsUserId,
  });
}

/** Publication/re-enable pins the exact stored source before any head owner. */
export async function prepareLoopRevision(
  tx: Tx,
  loopId: string,
  raw?: z.input<typeof publishLoopInput>,
): Promise<void> {
  const input = raw ? publishLoopInput.parse(raw) : undefined;
  const discover = async () => {
    const [row] = await tx
      .select({ head: projectLoops, subscription: projectSubscriptions })
      .from(projectLoops)
      .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
      .where(eq(projectLoops.id, loopId))
      .limit(1);
    return row;
  };
  const row = await discover();
  if (!row || row.head.deletedAt) throw new Error("Loop not found");
  const trigger = input?.trigger;
  const event = trigger
    ? loopEventTypes(trigger.provider).find((type) => type.type === trigger.eventTypes[0])
    : null;
  if (trigger && !event) throw new Error("Unknown event type");
  await prepareMetadataAuthority(
    tx,
    {
      accountId: row.head.accountId,
      projectId: row.head.projectId,
      subscriptionId: row.subscription.id,
      provider: trigger?.provider ?? row.subscription.provider,
      authorityKind: event?.authorityKind ?? row.subscription.authorityKind,
      config: trigger?.authorityConfig ?? row.subscription.authorityConfig,
      runAsUserId: input?.runAsUserId,
    },
    async () => {
      if (!isDeepStrictEqual(row, await discover())) throw new NormalWorkPreparationChangedError();
    },
  );
  pinLoop(tx, row);
}

/**
 * Seed roots pre-acquire the same complete provider prefix their constructors consume.
 * A root that also writes the project row asks for `projectRowLock: "no key update"`
 * and waits for it: NOWAIT would refuse it behind every normal-work FOR SHARE
 * holder. Its only earlier locks are the account and provider prefix, so the
 * wait keeps the normal-work order.
 */
export async function prepareLoopSeed(
  tx: Tx,
  target: SeedTarget & { remoteAuthority?: ForgeRemoteAuthority },
  options: Readonly<{
    projectRowLock?: NormalProjectRowLock;
    /** Run-as members of existing loops this root republishes. */
    principals?: readonly string[];
  }> = {},
): Promise<void> {
  const provider = target.connection.provider;
  const remote = target.remoteAuthority;
  if (remote) {
    const ref = forgeRemoteRef(remote);
    if (
      provider !== remote.provider ||
      target.projectId !== ref.projectId ||
      target.connection.accountId !== ref.accountId ||
      target.connection.connectionKey !== forgeConnectionKey(remote.provider, remote.config)
    )
      throw new NormalWorkPreparationChangedError();
    assertRemoteCoverageHeld(tx, ref.accountId);
    await prepareNormalWorkProjectParticipants(
      tx,
      [ref.projectId],
      [ref.accountId],
      "nowait",
      options.projectRowLock,
    );
    const principals = [...new Set([discoverSeedPrincipal(target), ...(options.principals ?? [])])];
    await withNormalWorkProviderPrefix(tx, async () => {
      for (const userId of principals.sort())
        await lockMetadataPrincipal(tx, ref.accountId, ref.projectId, userId);
    });
    await lockForgeRemoteTargets(tx, [ref], { write: options.projectRowLock === "no key update" });
    if (!(await revalidateForgeRemoteAuthority(tx, remote, { activation: "epoch" })))
      throw new NormalWorkPreparationChangedError();
    recordMetadataAuthority(tx, {
      projectId: ref.projectId,
      provider,
      config: {
        ...remote.config,
        repository: { host: remote.repository.host, id: remote.repository.id },
      },
    });
    return;
  }
  if (provider === "slack") {
    const source = await readSlackSeedOwners(tx, target.connection, target.projectId);
    await prepareMetadataAuthority(tx, {
      accountId: target.connection.accountId,
      projectId: target.projectId,
      subscriptionId: randomUUID(),
      provider,
      authorityKind: "slack_installation",
      config: { connectionId: target.connection.connectionKey },
      runAsUserId: source.binding?.createdBy,
    });
    return;
  }
  const principal = discoverSeedPrincipal(target);
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, target.projectId))
    .limit(1);
  await prepareNormalWorkProjectParticipants(
    tx,
    [target.projectId],
    [target.connection.accountId],
    options.projectRowLock === "no key update" ? "wait" : "nowait",
    options.projectRowLock,
  );
  recheckNormalWorkProjectParticipants(tx, async () => {
    const [current] = await tx
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, target.projectId))
      .limit(1);
    if (!isDeepStrictEqual(project, current) || principal !== discoverSeedPrincipal(target))
      throw new NormalWorkPreparationChangedError();
  });
  await withNormalWorkProviderPrefix(tx, async () => {
    if (provider !== "github" && provider !== "gitlab") {
      await lockMetadataPrincipal(tx, target.connection.accountId, target.projectId, principal);
      return;
    }
    const config = parseForgeConnectionKey(provider, target.connection.connectionKey);
    if (!config || !project?.repoUrl) return;
    const repositoryId = await resolveProjectRepositoryId(tx, project);
    if (!repositoryId) return;
    const frozen = await freezeForgeConnection(tx, {
      accountId: target.connection.accountId,
      projectId: target.projectId,
      provider,
      config,
      repository: {
        host: new URL(project.repoUrl).host,
        id: repositoryId,
        fullPath: parseGitLabRepoUrl(project.repoUrl).projectPath,
        url: project.repoUrl,
      },
    });
    if (!frozen || !(await revalidateForgeConnection(tx, frozen, target.projectId))) return;
    const event = loopEventTypes(provider)[0];
    if (!event) throw new Error("Unknown event type");
    await acquireMetadataAuthority(tx, {
      accountId: target.connection.accountId,
      projectId: target.projectId,
      subscriptionId: randomUUID(),
      provider,
      authorityKind: event.authorityKind,
      config: { ...config, repository: { host: frozen.repository.host, id: frozen.repository.id } },
    });
    await lockMetadataPrincipal(tx, target.connection.accountId, target.projectId, principal);
    for (const userId of [...new Set(options.principals)].sort())
      if (userId !== principal)
        await lockMetadataPrincipal(tx, target.connection.accountId, target.projectId, userId);
    recordMetadataAuthority(tx, {
      projectId: target.projectId,
      provider,
      config: { ...config, repository: { host: frozen.repository.host, id: frozen.repository.id } },
    });
  });
}

/** Directory grants may create a binding; reserve its exact identity before the project batch. */
export async function prepareDirectoryRoutingMetadata(
  tx: Tx,
  connection: ConnectionIdentity,
  projectId: string,
  actingUserId?: string,
): Promise<string> {
  const discovered = await readSlackSeedOwners(tx, connection, projectId);
  const bindingId = discovered.binding?.id ?? ulid();
  await prepareNormalWorkProjectParticipants(
    tx,
    [
      projectId,
      ...(discovered.policy?.defaultProjectId ? [discovered.policy.defaultProjectId] : []),
    ],
    [connection.accountId],
    "nowait",
  );
  recheckNormalWorkProjectParticipants(tx, async () => {
    if (!isDeepStrictEqual(discovered, await readSlackSeedOwners(tx, connection, projectId)))
      throw new NormalWorkPreparationChangedError();
  });
  await withNormalWorkProviderPrefix(tx, async () => {
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, connection.connectionKey))
      .for("update");
    await lockSlackRoutingMetadataInstallationStorage(tx, connection.connectionKey);
    await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, connection.connectionKey),
          eq(projectIntegrations.projectId, projectId),
        ),
      )
      .for("update");
    if (discovered.binding && connection.provider === "slack")
      await lockCheckedSlackBindingSettingsProjection(tx, {
        bindingId,
        projectId,
        skipLocked: false,
      });
    recordNormalWorkProviderParticipant(
      tx,
      JSON.stringify(["provider_binding", "slack", connection.connectionKey, bindingId]),
    );
    if (connection.provider === "slack")
      await lockMetadataPrincipal(
        tx,
        connection.accountId,
        projectId,
        discovered.binding?.createdBy ?? actingUserId,
      );
  });
  recordMetadataAuthority(tx, {
    projectId,
    provider: "slack",
    config: { connectionId: connection.connectionKey },
  });
  return bindingId;
}

/** Default selection is a positive binding root, including its stored-default participant. */
export async function prepareConnectionDefault(
  tx: Tx,
  connection: ConnectionIdentity,
  projectId: string,
): Promise<void> {
  if (connection.provider === "slack") {
    await prepareDirectoryRoutingMetadata(tx, connection, projectId);
    return;
  }
  const event = loopEventTypes(connection.provider)[0];
  if (!event) throw new Error("Unknown event type");
  let config: JsonObject = {};
  if (connection.provider === "github" || connection.provider === "gitlab") {
    const options = await getAuthorityKind(event.authorityKind).listConnections?.(tx, {
      accountId: connection.accountId,
      projectId,
    });
    const selected = options?.find((option) => option.key === connection.connectionKey);
    if (!selected)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `${connection.provider} connection ${connection.connectionKey} is no longer available to project ${projectId}`,
      });
    config = selected.authorityConfig;
  }
  if (event.authorityKind === "installation") config = { connectionId: connection.connectionKey };
  await prepareMetadataAuthority(tx, {
    accountId: connection.accountId,
    projectId,
    subscriptionId: randomUUID(),
    provider: connection.provider,
    authorityKind: event.authorityKind,
    config,
  });
}

/** Schedule withdrawal retains neutral clocks; only healthy roots may repair a missing default. */
export async function prepareLoopWithdrawal(tx: Tx, loopId: string): Promise<void> {
  const discover = async () => {
    const [row] = await tx
      .select({ head: projectLoops, subscription: projectSubscriptions })
      .from(projectLoops)
      .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
      .where(eq(projectLoops.id, loopId))
      .limit(1);
    return row;
  };
  const discovered = await discover();
  if (discovered?.subscription.provider !== "schedule") return;
  const account = await lockAccountDeletionAuthority(tx, discovered.head.accountId);
  if (account.deletionStartedAt === null) await lockAccountNotDeleting(tx, account.id);
  // Schedule has no external credential/provider prefix before this project.
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, discovered.head.projectId))
    .for("share", { noWait: true });
  if (!project) throw new NormalWorkPreparationChangedError();
  if (!isDeepStrictEqual(discovered, await discover()))
    throw new NormalWorkPreparationChangedError();
  pinLoop(tx, discovered);
  if (
    account.deletionStartedAt === null &&
    project.canvasDeletionStartedAt === null &&
    !project.flags?.providerReportDeletionToken
  ) {
    await lockNormalWorkProjects(tx, [project.id]);
  }
}
