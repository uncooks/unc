import { digest } from "@/server/git/legacy-authority";
import { tagRevision } from "./tag-identity";
import { consumeTagStage, reserveTagStage, observedTag } from "./tag-stage";
import { randomUUID } from "node:crypto";
import { and, arrayContains, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  accountIntegrations,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  projectGitRemotes,
  projectLoops,
  projectRoutingKeys,
  projectSubscriptions,
  projects,
  tasks,
} from "@/server/db/schema";
import { parseGitlabBotConfig } from "@/server/git/gitlab-bot/config";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import type {
  RemoteHookAdmittedDelivery,
  RemoteHookConsumer,
  RemoteHookRetryEnvelope,
} from "@/server/git/remote-hook-contracts";
import { parseGitLabRepoUrl, sameRepositoryUrl } from "@/server/git/repo-url";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import type { Tx } from "@/server/task-state/tx";
import {
  admitFrozenForgeOccurrence,
  forgeRoutingAttemptId,
  readForgeRepositoryDefaultProject,
} from "../routing/admission";
import {
  readForgeMutationOrigin,
  heldRetraction,
  pendingRetraction,
} from "../routing/mutation-origin";
import type { NormalizedOccurrence } from "../routing/registry";
import {
  forgeConnectionKey,
  forgePayloadSchema,
  forgeRemoteSubscriptionConfigSchema,
  forgeRepositorySchema,
  type ForgeRemoteAuthority,
} from "./contracts";
import { gitlabCiRequest, normalizeCredentiallessForgeFacts } from "./core-facts";
import { normalizeGithub } from "./github/normalize";
import { normalizeGitlab } from "./gitlab/normalize";
import { forgeObservedRepository, id, object } from "./normalize";
import { resolveRemoteForgeProjectDesignation } from "./project-designation";
import {
  isForgeRemoteActivated,
  matchesForgeRemoteSubscription,
  prepareForgeRemoteAuthority,
  snapshotForgeRemote,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import {
  frozenOccurrenceSchema,
  forgeRoutingSnapshotSchema,
  type ForgeRoutingEvidence,
  type ForgeRoutingSnapshot,
} from "./remote-ingress-contracts";
import {
  lockForgeCanonicalRouting,
  readForgeCanonicalOwner,
  sameForgeRoutingRepository as sameRepository,
  verifyRetainedForgeRoutingOrigin,
} from "./remote-routing-owner";
import { identifyForgeCodeOwner } from "./routing-types";
import { stageForgeRepositoryFact } from "./state-facts";
import { forgeSemanticContentHash } from "./semantic-content";

type Routing = ForgeRoutingEvidence["routing"];

function connectionOf(authority: ForgeRemoteAuthority) {
  return {
    accountId: authority.accountId,
    provider: authority.provider,
    connectionKey: forgeConnectionKey(authority.provider, authority.config),
  };
}

function normalizationRepository(input: RemoteHookRetryEnvelope, authority: ForgeRemoteAuthority) {
  const { provider, repository } = authority;
  try {
    const observed = forgeObservedRepository(provider, input.payload, repository.url);
    if (
      observed &&
      sameRepository(authority, { provider, repository: observed }) &&
      sameRepositoryUrl(observed.url, repository.url, provider)
    )
      return observed;
  } catch {
    // A malformed optional web URL does not change the verified repository.
  }
  return repository;
}

/** Discovery uses the retained account prefix, never locks another destination out of order. */
export async function discoverDestinations(
  tx: Tx,
  target: Pick<
    RemoteHookRetryEnvelope["target"],
    "accountId" | "remoteId" | "provider" | "origin" | "forgeRepoId"
  >,
  source: ForgeRemoteAuthority,
) {
  const rows = await tx
    .select({
      remoteId: projectGitRemotes.id,
      projectId: projectGitRemotes.projectId,
      accountId: projectGitRemotes.accountId,
      provider: projectGitRemotes.gitProvider,
      repoUrl: projectGitRemotes.repoUrl,
      origin: projectGitRemotes.origin,
      forgeRepoId: projectGitRemotes.forgeRepoId,
      defaultBranch: projectGitRemotes.defaultBranch,
      slug: projects.slug,
      forgeAutomation: projectGitRemotes.forgeAutomation,
      activationEpoch: projectGitRemotes.forgeAutomationEpoch,
    })
    .from(projectGitRemotes)
    .innerJoin(projects, eq(projects.id, projectGitRemotes.projectId))
    .where(
      and(
        eq(projectGitRemotes.accountId, target.accountId),
        eq(projectGitRemotes.origin, target.origin),
        eq(projectGitRemotes.gitProvider, target.provider),
        eq(projectGitRemotes.forgeRepoId, target.forgeRepoId),
        eq(projectGitRemotes.state, "attached"),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .orderBy(asc(projectGitRemotes.projectId), asc(projectGitRemotes.id))
    .limit(513);
  const authorized = new Map<string, string>();
  const destinations = new Map<string, ForgeRemoteAuthority>();
  if (rows.length > 512) return { authorized, destinations, overflow: true };
  const expectedKey = connectionOf(source).connectionKey;
  for (const row of rows) {
    const authority =
      row.remoteId === target.remoteId ? source : await prepareForgeRemoteAuthority(tx, row);
    if (
      !authority ||
      connectionOf(authority).connectionKey !== expectedKey ||
      authority.anchor.integrationId !== source.anchor.integrationId ||
      !sameRepository(source, authority)
    )
      continue;
    authorized.set(row.projectId, row.slug);
    if (isForgeRemoteActivated(row, authority)) destinations.set(row.projectId, authority);
  }
  return { authorized, destinations, overflow: false };
}

async function selectCreationProject(
  tx: Tx,
  occurrence: NormalizedOccurrence,
  authority: ForgeRemoteAuthority,
  designated: Routing["designation"],
  eligibleProjectIds: ReadonlySet<string>,
): Promise<Pick<Routing, "createProjectId" | "projectRefusal">> {
  if (designated) {
    if (designated.status !== "valid")
      return {
        createProjectId: null,
        projectRefusal: designated.status === "ambiguous" ? "ambiguous_project" : "invalid_project",
      };
    return { createProjectId: designated.projectId, projectRefusal: null };
  }
  const connection = connectionOf(authority);
  for (const key of occurrence.routingKeys) {
    const [row] = await tx
      .select({ projectId: projectRoutingKeys.projectId })
      .from(projectRoutingKeys)
      .where(
        and(
          eq(projectRoutingKeys.accountId, connection.accountId),
          eq(projectRoutingKeys.provider, connection.provider),
          eq(projectRoutingKeys.connectionKey, connection.connectionKey),
          eq(projectRoutingKeys.routingKey, key.key),
        ),
      );
    if (row && eligibleProjectIds.has(row.projectId))
      return { createProjectId: row.projectId, projectRefusal: null };
  }
  const fallback = await readForgeRepositoryDefaultProject(tx, connection, {
    origin: new URL(authority.repository.url).origin,
    id: authority.repository.id,
  });
  if (fallback && eligibleProjectIds.has(fallback))
    return { createProjectId: fallback, projectRefusal: null };
  if (eligibleProjectIds.size === 1)
    return { createProjectId: [...eligibleProjectIds][0] ?? null, projectRefusal: null };
  return {
    createProjectId: null,
    projectRefusal: eligibleProjectIds.size > 1 ? "ambiguous_project" : null,
  };
}

async function frozenSubscriptions(
  tx: Tx,
  occurrence: NormalizedOccurrence,
  route: Pick<Routing, "createProjectId" | "destinations">,
): Promise<Routing["candidates"]> {
  const destinations = new Map(
    route.destinations.map((destination) => [destination.anchor.projectId, destination]),
  );
  if (!destinations.size) return [];
  const rows = await tx
    .select({ subscription: projectSubscriptions, loop: projectLoops })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectSubscriptions.accountId, occurrence.accountId),
        eq(projectSubscriptions.provider, occurrence.provider),
        eq(projectSubscriptions.connectionKey, occurrence.connectionKey),
        inArray(projectSubscriptions.projectId, [...destinations.keys()]),
        arrayContains(projectSubscriptions.eventTypes, [occurrence.envelope.type]),
        isNull(projectLoops.deletedAt),
      ),
    )
    .orderBy(asc(projectLoops.priority), asc(projectSubscriptions.id))
    .limit(2049);
  if (rows.length > 2048) return [];
  return rows.flatMap(({ subscription, loop }) => {
    const destination = destinations.get(subscription.projectId);
    const config = forgeRemoteSubscriptionConfigSchema.safeParse(subscription.authorityConfig);
    if (
      !destination ||
      !config.success ||
      !matchesForgeRemoteSubscription(destination, config.data) ||
      !loop.currentRevisionId ||
      (loop.action === "create" && subscription.projectId !== route.createProjectId) ||
      (subscription.routingKey &&
        !occurrence.routingKeys.some((key) => key.key === subscription.routingKey))
    )
      return [];
    return [
      {
        subscriptionId: subscription.id,
        projectId: subscription.projectId,
        loopId: loop.id,
        revisionId: loop.currentRevisionId,
        action: loop.action,
        priority: loop.priority,
        enabled: subscription.enabled && loop.enabled,
        routingKey: subscription.routingKey,
      },
    ];
  });
}

async function freezeRouting(
  tx: Tx,
  occurrence: NormalizedOccurrence,
  source: ForgeRemoteAuthority,
  discovery: Awaited<ReturnType<typeof discoverDestinations>>,
  mode: "bind" | "preview" = "bind",
): Promise<Routing> {
  const { authorized, destinations, overflow } = discovery;
  const payload = forgePayloadSchema.parse(occurrence.payload);
  const slug = "command" in payload ? payload.command?.projectSlug : undefined;
  const eligibleProjectIds = new Set(authorized.keys());
  const designation = slug
    ? await resolveRemoteForgeProjectDesignation(tx, {
        accountId: source.accountId,
        projectSlug: slug,
        eligibleProjectIds,
      })
    : null;
  const semanticId = occurrence.occurrenceId;
  if (mode === "bind")
    await lockForgeCanonicalRouting(tx, source, {
      conversationKey: occurrence.conversationKey,
      subjectKey: occurrence.subjectKey,
      semanticId,
    });
  const deletion = await heldRetraction(tx, occurrence, source);
  if (deletion)
    return {
      semanticId,
      designation: null,
      owner: null,
      ownerRefusal: null,
      projectRefusal: null,
      createProjectId: deletion.target.anchor.projectId,
      destinations: [deletion.target],
      candidates: [],
      retraction: deletion.retraction,
    };
  const conversationOwner = await readForgeCanonicalOwner(tx, source, occurrence);
  const requiresHead =
    payload.kind === "push" ||
    (payload.kind === "pr" && occurrence.envelope.type !== "gitlab.review.submitted");
  const codeOwner =
    requiresHead || !conversationOwner
      ? await identifyForgeCodeOwner(tx, source, payload, occurrence.envelope.type)
      : null;
  const discovered = requiresHead ? codeOwner : (conversationOwner ?? codeOwner);
  let owner: Routing["owner"] = null;
  let ownerRefusal = discovered && "refused" in discovered ? discovered.refused : null;
  if (requiresHead && conversationOwner) {
    if ("refused" in conversationOwner) ownerRefusal = conversationOwner.refused;
    else if (!discovered) ownerRefusal = "stale_head";
    else if ("taskId" in discovered && discovered.taskId !== conversationOwner.taskId)
      ownerRefusal = "ambiguous_owner";
  }
  if (!ownerRefusal && discovered && "taskId" in discovered) {
    const [task] = await tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        remoteId: tasks.remoteId,
        deliveryCode: tasks.deliveryCode,
        codeTarget: tasks.codeTarget,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, discovered.taskId), eq(projects.accountId, source.accountId)));
    const dest = task ? destinations.get(task.projectId) : null;
    if (
      !task ||
      !dest ||
      (task.remoteId !== dest.anchor.remoteId &&
        (task.remoteId !== null || task.deliveryCode === "required" || task.codeTarget !== null))
    ) {
      ownerRefusal = "owner_unauthorized";
    } else {
      owner = {
        taskId: task.id,
        projectId: task.projectId,
        remoteId: dest.anchor.remoteId,
        headPending: requiresHead,
        ...(codeOwner && "taskId" in codeOwner && codeOwner.pushOwner
          ? {
              pushId: codeOwner.pushOwner.pushId,
              codeTargetEpoch: codeOwner.pushOwner.codeTargetEpoch,
            }
          : {}),
      };
    }
  }

  let { createProjectId, projectRefusal } = overflow
    ? { createProjectId: null, projectRefusal: "too_many_forge_destinations" }
    : await selectCreationProject(tx, occurrence, source, designation, eligibleProjectIds);
  const original = await readForgeMutationOrigin(
    tx,
    occurrence,
    source,
    createProjectId,
    owner || ownerRefusal ? undefined : eligibleProjectIds,
  );
  if (original && typeof original !== "string") {
    createProjectId = null;
    ownerRefusal = original.refused;
  } else if (owner || ownerRefusal) {
    createProjectId =
      occurrence.eventClass === "input_mutation" ? (owner?.projectId ?? null) : null;
    if (original && original !== owner?.projectId) {
      createProjectId = null;
      ownerRefusal = "owner_changed";
    }
  } else if (original) {
    createProjectId = original;
    projectRefusal = null;
  }
  if (createProjectId && !destinations.has(createProjectId)) {
    createProjectId = null;
    projectRefusal = "forge_automation_not_configured";
  }
  const pendingOriginal =
    mode === "bind" &&
    !owner &&
    !ownerRefusal &&
    !projectRefusal &&
    createProjectId &&
    original === createProjectId
      ? await pendingRetraction(tx, occurrence, source, createProjectId)
      : undefined;
  const base = {
    ...(pendingOriginal ? { pendingOriginal } : {}),
    semanticId,
    designation,
    destinations: [...destinations.values()],
    createProjectId,
    projectRefusal,
    ownerRefusal,
    owner,
  };
  return { ...base, candidates: await frozenSubscriptions(tx, occurrence, base) };
}

/** Synthetic Test Match shares the local routing snapshot, never the signed receipt writer. */
export async function previewRemoteRouting(
  tx: Tx,
  projectId: string,
  occurrence: NormalizedOccurrence,
): Promise<ForgeRoutingEvidence | { refused: string } | null> {
  const payload = forgePayloadSchema.safeParse(occurrence.payload).data;
  if (!payload) return null;
  const r = projectGitRemotes;
  const rows = await tx
    .select({
      remoteId: r.id,
      accountId: r.accountId,
      projectId: r.projectId,
      epoch: r.forgeAutomationEpoch,
      active: r.forgeAutomation,
      origin: r.origin,
    })
    .from(r)
    .where(
      and(
        eq(r.accountId, occurrence.accountId),
        eq(r.projectId, projectId),
        eq(r.forgeRepoId, payload.repository.id),
        eq(r.origin, new URL(payload.repository.url).origin),
      ),
    );
  if (!rows.length) return null;
  const [ref] = rows;
  if (!ref || rows.length !== 1) return { refused: "repository_identity_mismatch" } as const;
  const authority = await prepareForgeRemoteAuthority(tx, ref);
  if (
    !authority ||
    !sameRepositoryUrl(payload.repository.url, authority.repository.url, authority.provider) ||
    occurrence.connectionKey !== connectionOf(authority).connectionKey ||
    !(await revalidateForgeRemoteAuthority(tx, authority, { activation: "enabled" }))
  )
    return { refused: "forge_automation_not_configured" } as const;
  const discovery = await discoverDestinations(
    tx,
    { ...ref, provider: authority.provider, forgeRepoId: authority.repository.id },
    authority,
  );
  const routing = await freezeRouting(tx, occurrence, authority, discovery, "preview");
  return { mode: "remote_ingress", authority, routing } satisfies ForgeRoutingEvidence;
}

async function firstBind(
  tx: Tx,
  { input, automation }: RemoteHookAdmittedDelivery,
  capture?: (item: FrozenTag) => void,
  selected?: {
    routes: Map<string, Routing>;
    authority: ForgeRemoteAuthority;
    discovery: Awaited<ReturnType<typeof discoverDestinations>>;
  },
): Promise<ForgeRoutingSnapshot> {
  assertRemoteCoverageHeld(tx, input.target.accountId);
  const authority =
    selected?.authority ??
    (automation ? await prepareForgeRemoteAuthority(tx, input.target, automation) : null);
  if (!authority) return { version: 1, authority: null, occurrences: [] };
  const discovery =
    selected?.discovery ?? (await discoverDestinations(tx, input.target, authority));
  const bots =
    input.target.provider === "gitlab"
      ? await tx
          .select({ config: accountIntegrations.config })
          .from(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.accountId, authority.accountId),
              eq(accountIntegrations.provider, "gitlab_bot"),
            ),
          )
      : [];
  const context = {
    authority,
    receivedAt: new Date(input.receivedAt),
    deliveryId: input.deliveryId,
    appSlug: input.appSlug,
    projectSlugs: [...discovery.authorized.values()],
    botUserIds: bots.flatMap(({ config }) => {
      const bot = parseGitlabBotConfig(config);
      return bot?.host === authority.repository.host ? [bot.botUserId] : [];
    }),
  };
  const normalize = authority.provider === "github" ? normalizeGithub : normalizeGitlab;
  const normalized = normalize(input.event, input.payload, context).sort((a, b) =>
    a.occurrenceId.localeCompare(b.occurrenceId),
  );
  const observedRepository = normalizationRepository(input, authority);
  // Hash the legacy-compatible web URL projection, but persist the exact
  // attached repository for permission checks, enrichment and routing.
  const observedOccurrences =
    observedRepository.url !== authority.repository.url
      ? new Map(
          normalize(input.event, input.payload, {
            ...context,
            authority: { ...authority, repository: observedRepository },
          }).map((item) => [item.occurrenceId, item]),
        )
      : null;
  const occurrences: ForgeRoutingSnapshot["occurrences"] = [];
  for (const item of normalized) {
    if (
      item.eventClass !== "fresh" &&
      item.eventClass !== "input_mutation" &&
      item.eventClass !== "state_fact"
    )
      continue;
    const payload = forgePayloadSchema.parse(item.payload);
    const tag =
      payload.kind === "tag" || payload.kind === "release"
        ? tagRevision(input.target, payload, input.payload, input)
        : null;
    if (tag && (!capture || item.eventClass !== "fresh")) continue;
    const binding =
      input.source.kind === "direct"
        ? ["direct", input.target.remoteId]
        : ["installation", input.source.installationId];
    const observed = observedOccurrences?.get(item.occurrenceId) ?? item;
    const route = tag
      ? {
          semanticId: tag.semanticId,
          designation: null,
          createProjectId: null,
          projectRefusal: null,
          ownerRefusal: null,
          owner: null,
          destinations: [...discovery.destinations.values()],
        }
      : null;
    const routing = route
      ? { ...route, candidates: await frozenSubscriptions(tx, item, route) }
      : (selected?.routes.get(item.occurrenceId) ??
        (await freezeRouting(tx, item, authority, discovery)));
    if (!tag) selected?.routes.set(item.occurrenceId, routing);
    const frozen = frozenOccurrenceSchema.parse({
      occurrenceId: forgeRoutingAttemptId([
        input.target.accountId,
        input.target.projectId,
        input.target.remoteId,
        ...binding,
        input.deliveryId,
        tag?.semanticId ?? item.occurrenceId,
      ]),
      payloadHash: observed.payloadHash,
      eventClass: item.eventClass,
      envelope: { ...item.envelope, provider: authority.provider },
      payload,
      routingKeys: item.routingKeys,
      subjectKey: tag ? "event:" + tag.semanticId : item.subjectKey,
      conversationKey: item.conversationKey,
      parentSubjectKey: item.parentSubjectKey,
      subjectRevision: tag?.key ?? item.subjectRevision,
      isDelete: item.isDelete,
      reopenAuthority: item.reopenAuthority,
      routing: {
        ...routing,
        semanticHash: forgeSemanticContentHash({
          payload: observed.payload,
          actor: observed.envelope.actor,
          eventType: observed.envelope.type,
        }),
      },
    });
    if (tag) capture?.(frozen);
    else occurrences.push(frozen);
  }
  return forgeRoutingSnapshotSchema.parse({ version: 1, authority, occurrences });
}

async function stageFacts(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  reservation?: { binding: string; phase: "reserve" | "consume" } | { phase: "admit" },
  dedicatedTags = false,
) {
  const { target, source } = input;
  const repository = forgeRepositorySchema.parse({
    host: new URL(target.origin).host,
    id: target.forgeRepoId,
    url: target.repoUrl,
    fullPath: parseGitLabRepoUrl(target.repoUrl).projectPath,
  });
  const facts = normalizeCredentiallessForgeFacts(input.event, input.payload, {
    authority: { provider: target.provider, accountId: target.accountId, repository },
    receivedAt: new Date(input.receivedAt),
  });
  // Routing evidence only: preserve semantic keys and payload hashes on replay.
  const pipelineId =
    target.provider === "gitlab"
      ? id(
          input.event === "Pipeline Hook"
            ? object(input.payload.object_attributes).id
            : input.payload.pipeline_id,
        )
      : "";
  let admitted = false;
  for (const occurrence of facts)
    if (
      (!dedicatedTags || occurrence.envelope.type !== target.provider + ".tag.state") &&
      (await stageForgeRepositoryFact(tx, {
        target,
        source,
        occurrence,
        reservation: reservation && {
          ...reservation,
          pipelineId,
          gitlabMr:
            target.provider === "gitlab" ? gitlabCiRequest(input.event, input.payload) : undefined,
        },
        signedGitlabId: input.signedGitlabMessage ? input.deliveryId : undefined,
      })) === "admitted"
    )
      admitted = true;
  return { admitted, hasFacts: facts.length > 0 };
}

async function consume(
  tx: Tx,
  { input, automation, selected }: RemoteHookAdmittedDelivery,
): ReturnType<RemoteHookConsumer> {
  const { target, forgeRouting: snapshot } = input;
  assertRemoteCoverageHeld(tx, target.accountId);
  if (!snapshot) return "rejected";
  const { admitted: factsAdmitted, hasFacts } = await stageFacts(
    tx,
    input,
    snapshot.machine ? { binding: snapshot.machine.binding, phase: "consume" } : { phase: "admit" },
    snapshot.machine?.staged?.startsWith("tag:"),
  );
  if (snapshot.machine?.staged?.startsWith("tag:"))
    return consumeTagStage(tx, input, snapshot.machine);
  const source = snapshot.authority;
  if (
    !source ||
    !automation ||
    source.anchor.remoteId !== target.remoteId ||
    source.anchor.projectId !== target.projectId ||
    source.accountId !== target.accountId ||
    (!selected && !(await revalidateForgeRemoteAuthority(tx, source)))
  ) {
    return factsAdmitted ? "admitted" : hasFacts ? "duplicate" : source ? "rejected" : "admitted";
  }
  let admitted = factsAdmitted;
  let hasAttempts = hasFacts;
  const connection = connectionOf(source);
  const liveProjects = new Map<string, boolean>();
  for (const { routing, ...occurrence } of snapshot.occurrences) {
    hasAttempts = true;
    if (!selected)
      for (const destination of routing.destinations) {
        const { projectId } = destination.anchor;
        if (!liveProjects.has(projectId))
          liveProjects.set(
            projectId,
            await revalidateForgeRemoteAuthority(tx, destination, { activation: "enabled" }),
          );
      }
    // Keep the original route evidence for owner checks and retirement; a
    // disappeared candidate can never gain permission by waiting for recovery.
    const candidates = selected
      ? routing.candidates
      : routing.candidates.filter((candidate) => liveProjects.get(candidate.projectId));
    const result = await admitFrozenForgeOccurrence(
      tx,
      {
        ...connection,
        ...occurrence,
        receivedAt: new Date(occurrence.envelope.receivedAt),
      },
      {
        mode: "remote_ingress",
        authority: source,
        routing,
      },
      candidates,
    );
    if (result.conflict) throw new WebhookDeliveryConflictError();
    admitted ||= !result.duplicate;
  }
  return admitted || !hasAttempts ? "admitted" : "duplicate";
}

/** @public Staged receiver and recovery share this exact first-bind and admission pair. */
export function createForgeRemoteIngress(options?: {
  stageVerified?: VerifiedStage;
}): RemoteHookConsumer {
  const installation: NonNullable<RemoteHookConsumer["installation"]> = async (
    tx,
    deliveries,
    overflow,
  ) => {
    const authorized = new Map<string, string>();
    const destinations = new Map<string, ForgeRemoteAuthority>();
    const resolved = [];
    for (const d of deliveries) {
      const row = d.selected;
      if (!row || !d.automation) throw Error("Missing locked App selection");
      const authority = await snapshotForgeRemote(tx, row, d.automation, { row });
      if (!authority) throw Error("Invalid App authority");
      if (!overflow) {
        authorized.set(row.projectId, row.slug);
        if (isForgeRemoteActivated(row, authority)) destinations.set(row.projectId, authority);
      }
      resolved.push({ d, authority });
    }
    const discovery = { authorized, destinations, overflow };
    const routes = new Map<string, Routing>();
    for (const { d, authority } of resolved) {
      let tag: FrozenTag | undefined;
      const snapshot = await firstBind(
        tx,
        d,
        options?.stageVerified === stageVerified
          ? (item) => {
              tag = item;
            }
          : undefined,
        { authority, discovery, routes },
      );
      const { payload, event } = d.input;
      if (
        options &&
        (/release|tag/i.test(event) ||
          (typeof payload.ref === "string" && payload.ref.startsWith("refs/tags/")))
      ) {
        const binding = randomUUID();
        const staged = await options.stageVerified?.(tx, { ...d, binding, snapshot, tag });
        if (staged?.startsWith("tag:")) snapshot.machine = { binding, staged };
        if (!staged) throw Error("Verified tag staging required");
      }
      await consume(tx, { ...d, input: { ...d.input, forgeRouting: snapshot } });
    }
  };
  if (!options) return Object.assign(consume, { firstBind, installation });
  const receiver: RemoteHookConsumer = (tx, d) => {
    if (!d.input.forgeRouting?.machine) throw Error("Missing first-bound machine evidence");
    const { binding, staged } = d.input.forgeRouting.machine;
    if (
      receiver.signedStages &&
      (observedTag(d.input)
        ? staged !== "tag:" + binding
        : !staged && d.input.forgeRouting.occurrences.length)
    )
      throw new WebhookDeliveryConflictError();
    if (
      options.stageVerified === stageVerified &&
      staged !== undefined &&
      !staged.startsWith("tag:") &&
      staged !== journalReference(d.input, binding)
    )
      throw new WebhookDeliveryConflictError();
    return consume(tx, d);
  };
  receiver.signedStages = options.stageVerified === stageVerified;
  receiver.installation = installation;
  receiver.firstBind = async (tx, d) => {
    const dedicated = options.stageVerified === stageVerified;
    let tag: FrozenTag | undefined;
    const snapshot = await firstBind(
      tx,
      d,
      dedicated
        ? (item) => {
            tag = item;
          }
        : undefined,
    );
    const binding = randomUUID();
    const { hasFacts } = await stageFacts(tx, d.input, { binding, phase: "reserve" }, dedicated);

    const requiresStage =
      !!tag || snapshot.occurrences.length > 0 || !hasFacts || !!observedTag(d.input);
    const staged = requiresStage
      ? await options.stageVerified?.(tx, { ...d, binding, snapshot, tag })
      : undefined;
    if (requiresStage && !staged) throw Error("Verified Forge input staging required");
    return forgeRoutingSnapshotSchema.parse({ ...snapshot, machine: { binding, staged } });
  };
  return receiver;
}
type FrozenTag = ForgeRoutingSnapshot["occurrences"][number];
function journalReference(input: RemoteHookRetryEnvelope, binding: string) {
  return (
    "journal:" +
    digest([binding, input.target.remoteId, input.deliveryId, input.event, input.bodySha256])
  );
}
export const stageVerified: VerifiedStage = async (tx, d) =>
  (await reserveTagStage(tx, d)) ?? journalReference(d.input, d.binding);
export type VerifiedStage = (
  tx: Tx,
  source: RemoteHookAdmittedDelivery & {
    binding: string;
    snapshot: ForgeRoutingSnapshot;
    tag?: FrozenTag;
  },
) => Promise<string | undefined>;

/** @public Historical webhook transport receipts alone are not Forge success evidence. */
export async function readHistoricalForgeRoutingWinner(
  tx: Tx,
  evidence: ForgeRoutingEvidence,
  payloadHash: string,
  semanticHash: string | undefined,
) {
  const { authority, routing } = evidence;
  assertRemoteCoverageHeld(tx, authority.accountId);
  const rows = await tx
    .select({
      receiptId: integrationReceipts.id,
      receiptHash: integrationReceipts.payloadHash,
      inboxHash: integrationInbox.payloadHash,
      payload: integrationInbox.payload,
      actor: integrationInbox.actor,
      eventType: integrationInbox.eventType,
      taskId: tasks.id,
      projectId: tasks.projectId,
      remoteId: tasks.remoteId,
      accessTarget: integrationInbox.accessTarget,
      connectionKey: integrationInbox.connectionKey,
    })
    .from(integrationReceipts)
    .innerJoin(
      integrationInboxDeliveries,
      eq(integrationInboxDeliveries.receiptId, integrationReceipts.id),
    )
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .innerJoin(tasks, eq(tasks.id, integrationReceipts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, authority.accountId),
        eq(integrationReceipts.accountId, authority.accountId),
        eq(integrationReceipts.provider, authority.provider),
        eq(integrationReceipts.occurrenceId, routing.semanticId),
        eq(integrationInbox.occurrenceId, routing.semanticId),
        eq(integrationInbox.accountId, authority.accountId),
        eq(integrationInbox.provider, authority.provider),
        eq(integrationInbox.connectionKey, integrationReceipts.connectionKey),
        eq(integrationInboxDeliveries.taskId, tasks.id),
        eq(integrationInboxDeliveries.destinationProjectId, tasks.projectId),
        eq(integrationInboxDeliveries.status, "settled"),
        inArray(integrationReceipts.decision, ["created", "followup"]),
      ),
    )
    .orderBy(asc(integrationReceipts.createdAt), asc(integrationReceipts.id));
  for (const row of rows) {
    if (
      row.receiptHash !== row.inboxHash ||
      (row.receiptHash !== payloadHash &&
        (!semanticHash || forgeSemanticContentHash(row) !== semanticHash))
    )
      continue;
    if (await verifyRetainedForgeRoutingOrigin(tx, authority, row))
      return { receiptId: row.receiptId, taskId: row.taskId };
  }
  return null;
}
