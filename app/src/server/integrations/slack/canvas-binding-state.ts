import { isDeepStrictEqual } from "node:util";
import type { SlackCanvasInstallationAuthority } from "@/server/db/json-types";
import {
  createSlackRoutingResolution,
  type SlackRoutingResolution,
  readSlackRoutingBinding,
  readSlackTaskChannelAuthorization,
} from "./routing-authority";
import { slackCoordinatesSchema } from "./routing-types";
import {
  readSlackCanvasChannelAuthority,
  snapshotSlackCanvasChannel,
  SlackCanvasAuthorityError,
  type SlackCanvasAuthority,
} from "./canvas-authority";
import { and, asc, desc, eq, inArray, isNull, max, ne, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accountIntegrationProjects,
  accountIntegrations,
  documentBindings,
  documentBindingWork,
  documentRevisions,
  documents,
  integrationEntities,
  projectIntegrations,
  projects,
  slackCanvasBindingState,
  slackInstallationSecrets,
  tasks,
  taskChannels,
  type DocumentBindingState,
  type IntegrationActionReceiptOperation,
  type SlackCanvasConversionPhase,
  type SlackCanvasMirrorStatus,
} from "@/server/db/schema";
import {
  bindingWorkId,
  createOwnedBinding,
  grantedPrincipals,
  readCanvasAccessEvidenceForBindings,
  isOpenSystemOp,
  ownedBindingId,
  providerScopeIdentity,
  readSystemOpsForBindings,
  resolveProviderScopeId,
  type AccessPrincipal,
  type BindingWorkFence,
  type SyncDb,
} from "@/server/integrations/provider-sync-storage";
import { requestCanvasSync } from "./canvas-sync-requests";

/**
 * Slack Canvas state of an owned binding, on top of the generic provider
 * sync storage. Every write is fenced by the binding's work lease.
 */

export type CanvasBindingStateRow = typeof slackCanvasBindingState.$inferSelect;
export type CanvasBindingStatePatch = Partial<
  Omit<CanvasBindingStateRow, "bindingId" | "projectId" | "createdAt" | "updatedAt">
>;

export const CANVAS_MIRROR_CREATION_PROVENANCE = "slack_canvas_mirror";

/**
 * The `document_bindings` row is a Slack Canvas mirror: an owned binding with
 * a Slack state row. Other provider document bindings (imported Notion pages,
 * provider-backed documents) never have one. The caller's query must have
 * `document_bindings` in scope.
 */
export function canvasMirrorBindingSql(): SQL {
  return sql`(${documentBindings.origin} = 'owned' AND EXISTS (
    SELECT 1 FROM ${slackCanvasBindingState}
    WHERE ${slackCanvasBindingState.bindingId} = ${documentBindings.id}
      AND ${slackCanvasBindingState.projectId} = ${documentBindings.projectId}
  ))`;
}

/** Generation encoded in `canvas_binding_<doc>_<gen>`, else 1. */
function generationFromBindingId(bindingId: string): number {
  const match = /_(\d+)$/.exec(bindingId);
  const generation = match ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(generation) && generation >= 1 ? generation : 1;
}

export async function readCanvasBindingState(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string }>,
): Promise<CanvasBindingStateRow | null> {
  const [row] = await db
    .select()
    .from(slackCanvasBindingState)
    .where(
      and(
        eq(slackCanvasBindingState.bindingId, input.bindingId),
        eq(slackCanvasBindingState.projectId, input.projectId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Read the state row, creating it for a binding that has none. Editable
 * bindings created before the Slack state table existed get `active` with
 * phase `editable`, other bindings `provisioning` without a phase. The
 * generation comes from `initial`, else from the binding id.
 */
export async function ensureCanvasBindingState(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    initial?: Readonly<{
      generation: number;
      mirrorStatus?: SlackCanvasMirrorStatus;
      carry?: Readonly<CanvasBindingStatePatch>;
    }>;
  }>,
): Promise<CanvasBindingStateRow | null> {
  const existing = await readCanvasBindingState(db, input);
  if (existing) return existing;
  const [binding] = await db
    .select({ id: documentBindings.id, state: documentBindings.state })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (!binding) return null;
  const editable = binding.state === "live";
  await db
    .insert(slackCanvasBindingState)
    .values({
      ...input.initial?.carry,
      bindingId: input.bindingId,
      projectId: input.projectId,
      generation: input.initial?.generation ?? generationFromBindingId(input.bindingId),
      mirrorStatus: input.initial?.mirrorStatus ?? (editable ? "active" : "provisioning"),
      conversionPhase: editable ? "editable" : null,
    })
    .onConflictDoNothing();
  return readCanvasBindingState(db, input);
}

/**
 * Update the state row in one statement fenced by the work lease: nothing is
 * written unless `fence` still holds an unexpired lease on its work row.
 */
export async function writeCanvasBindingState(
  db: SyncDb,
  fence: BindingWorkFence,
  input: Readonly<{ projectId: string; bindingId: string }>,
  patch: Readonly<CanvasBindingStatePatch>,
): Promise<boolean> {
  const rows = await db
    .update(slackCanvasBindingState)
    .set({ ...patch, updatedAt: new Date() })
    .where(
      and(
        eq(slackCanvasBindingState.bindingId, input.bindingId),
        eq(slackCanvasBindingState.projectId, input.projectId),
        sql`EXISTS (
          SELECT 1 FROM ${documentBindingWork}
          WHERE ${documentBindingWork.id} = ${fence.workId}
            AND ${documentBindingWork.bindingId} = ${input.bindingId}
            AND ${documentBindingWork.leaseToken} = ${fence.token}
            AND ${documentBindingWork.leaseExpiresAt} > CURRENT_TIMESTAMP
        )`,
      ),
    )
    .returning({ bindingId: slackCanvasBindingState.bindingId });
  return rows.length === 1;
}

/**
 * Owned bindings of a document that are attached and not removed, newest
 * generation first.
 */
async function attachedCanvasBindings(db: SyncDb, documentIds: readonly string[]) {
  if (documentIds.length === 0) return [];
  return db
    .select({ binding: documentBindings, state: slackCanvasBindingState })
    .from(documentBindings)
    .leftJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .where(
      and(
        inArray(documentBindings.documentId, [...new Set(documentIds)]),
        eq(documentBindings.origin, "owned"),
        ne(documentBindings.state, "removed"),
      ),
    )
    .orderBy(
      sql`${slackCanvasBindingState.generation} DESC NULLS LAST`,
      desc(documentBindings.createdAt),
    );
}

/**
 * Arm Canvas mirror work for a document through a sync request, inserted only
 * when the document has a non-removed owned binding. The sweep drain turns it
 * into `reconcile` work. Creates no binding. The drain reads the version under
 * the document lock. The request keeps failure backoff (`access: false`).
 */
export async function markCanvasBindingDirty(
  db: SyncDb,
  input: Readonly<{ projectId: string; documentId: string }>,
): Promise<void> {
  await requestCanvasSync(db, [
    { projectId: input.projectId, documentId: input.documentId, access: false },
  ]);
}

/**
 * A new binding uses an exact frozen installation, a current unambiguous core
 * channel host, or the credential/scope of the binding it replaces.
 */
export type CanvasBindingSource =
  | Readonly<{ hostTaskId: string }>
  | Readonly<{ installation: SlackCanvasInstallationAuthority }>
  | Readonly<{
      fromBinding: Readonly<{
        accountIntegrationId: string;
        projectIntegrationId: string;
        providerScopeId: string;
      }>;
    }>;

interface CanvasBindingIntegration {
  accountId: string;
  projectId: string;
  projectIntegrationId: string;
  projectBindingRevision: number;
  createdBy: string | null;
  accountIntegrationId: string;
  provider: "slack";
  displayName: string | null;
  lifecycleRevision: number;
  externalWorkspaceId: string | null;
  externalWorkspaceName: string | null;
}

/**
 * Enabled Slack project integrations on enabled installations that may serve
 * `projectId`: a `selected_projects` installation needs the project's grant.
 */
async function liveSlackProjectIntegrations(
  db: SyncDb,
  where: SQL | undefined,
): Promise<CanvasBindingIntegration[]> {
  const rows = await db
    .select({
      accountId: projectIntegrations.accountId,
      projectId: projectIntegrations.projectId,
      projectIntegrationId: projectIntegrations.id,
      projectBindingRevision: projectIntegrations.bindingRevision,
      createdBy: projectIntegrations.createdBy,
      accountIntegrationId: accountIntegrations.id,
      displayName: accountIntegrations.displayName,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
        eq(accountIntegrations.accountId, projectIntegrations.accountId),
        eq(accountIntegrations.provider, "slack"),
        isNull(accountIntegrations.disabledAt),
      ),
    )
    .leftJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projectIntegrations.projectId),
      ),
    )
    .where(
      and(
        isNull(projectIntegrations.disabledAt),
        sql`(${accountIntegrations.accessMode} <> 'selected_projects' OR ${accountIntegrationProjects.projectId} IS NOT NULL)`,
        where,
      ),
    )
    .orderBy(asc(projectIntegrations.id));
  return rows.map((row) => ({ ...row, provider: "slack" as const }));
}

function scopeIdOf(integration: CanvasBindingIntegration): string {
  return providerScopeIdentity({
    id: integration.accountIntegrationId,
    accountId: integration.accountId,
    provider: integration.provider,
    externalWorkspaceId: integration.externalWorkspaceId,
  }).id;
}

/** Resolve the exact current document-project credential; never select a newest ref or installation. */
async function resolveCanvasBindingIntegration(
  db: SyncDb,
  projectId: string,
  source: CanvasBindingSource,
): Promise<CanvasBindingIntegration | null> {
  if ("fromBinding" in source) {
    const [integration] = await liveSlackProjectIntegrations(
      db,
      and(
        eq(projectIntegrations.id, source.fromBinding.projectIntegrationId),
        eq(projectIntegrations.projectId, projectId),
        eq(accountIntegrations.id, source.fromBinding.accountIntegrationId),
      ),
    );
    return integration && scopeIdOf(integration) === source.fromBinding.providerScopeId
      ? integration
      : null;
  }
  const captured =
    "installation" in source
      ? source.installation
      : (await resolveCanvasBindingHost(db, projectId, source.hostTaskId))?.installation;
  if (!captured || captured.projectId !== projectId) return null;
  const [integration] = await liveSlackProjectIntegrations(
    db,
    and(
      eq(projectIntegrations.id, captured.projectIntegrationId),
      eq(projectIntegrations.projectId, projectId),
      eq(accountIntegrations.id, captured.accountIntegrationId),
      eq(accountIntegrations.accountId, captured.accountId),
      eq(accountIntegrations.lifecycleRevision, captured.lifecycleRevision),
      eq(accountIntegrations.accessRevision, captured.accessRevision),
      eq(projectIntegrations.bindingRevision, captured.bindingRevision),
    ),
  );
  return integration?.externalWorkspaceId === captured.externalWorkspaceId ? integration : null;
}

export interface CanvasBindingHost {
  installation: SlackCanvasInstallationAuthority;
  sourceInstallation: SlackCanvasInstallationAuthority;
  channel: ReturnType<typeof snapshotSlackCanvasChannel>;
  privateAuthority: SlackCanvasAuthority | null;
}

export function createCanvasHostResolution(db: SyncDb) {
  return {
    routing: createSlackRoutingResolution(db),
    hosts: new Map<string, Promise<CanvasBindingHost[]>>(),
    channels: new Map<string, (typeof taskChannels.$inferSelect)[]>(),
    channelGeneration: 0,
    authorizedChannels: new Map<string, typeof taskChannels.$inferSelect>(),
    refusedRefreshes: new Map<string, ReturnType<typeof snapshotSlackCanvasChannel>>(),
  };
}
export const canvasHostTaskColumns = {
  id: tasks.id,
  projectId: tasks.projectId,
  integrationOriginChannelKey: tasks.integrationOriginChannelKey,
};
interface CanvasHostTask {
  task: Pick<typeof tasks.$inferSelect, "id" | "projectId" | "integrationOriginChannelKey">;
  accountId: string;
}

/** Batch only within the current database scope and admission generation. */
export async function hydrateCanvasHostChannels(
  db: SyncDb,
  taskIds: readonly string[],
  resolution: ReturnType<typeof createCanvasHostResolution>,
) {
  if (resolution.routing.db !== db)
    throw new Error("Host resolution belongs to another database scope");
  if (resolution.channelGeneration !== resolution.routing.generation) {
    resolution.channels.clear();
    resolution.hosts.clear();
    resolution.authorizedChannels.clear();
    resolution.channelGeneration = resolution.routing.generation;
  }
  const missing = [...new Set(taskIds)].filter((id) => !resolution.channels.has(id));
  if (!missing.length) return;
  const channels = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        inArray(taskChannels.taskId, missing),
        eq(taskChannels.provider, "slack"),
        ne(taskChannels.status, "closed"),
      ),
    )
    .orderBy(asc(taskChannels.id));
  for (const id of missing) resolution.channels.set(id, []);
  for (const channel of channels) resolution.channels.get(channel.taskId)?.push(channel);
}

/** Every usable core Slack destination contributes its current provider authority. */
export async function resolveCanvasBindingHosts(
  db: SyncDb,
  documentProjectId: string,
  hostTaskId: string,
  resolution = createCanvasHostResolution(db),
  knownHost?: CanvasHostTask,
): Promise<CanvasBindingHost[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (resolution.routing.db !== db)
      throw new Error("Host resolution belongs to another database scope");
    await hydrateCanvasHostChannels(db, [hostTaskId], resolution);
    const generation = resolution.routing.generation;
    const key = JSON.stringify([documentProjectId, hostTaskId, generation]);
    let value = resolution.hosts.get(key);
    if (!value) {
      value = loadCanvasBindingHosts(
        db,
        documentProjectId,
        hostTaskId,
        resolution.routing,
        resolution.channels.get(hostTaskId) ?? [],
        resolution.authorizedChannels,
        resolution.refusedRefreshes,
        knownHost,
      );
      resolution.hosts.set(key, value);
    }
    const hosts = await value;
    if (generation !== resolution.routing.generation) continue;
    return hosts;
  }
  throw new SlackCanvasAuthorityError();
}

async function loadCanvasBindingHosts(
  db: SyncDb,
  documentProjectId: string,
  hostTaskId: string,
  routing: SlackRoutingResolution,
  channels: (typeof taskChannels.$inferSelect)[],
  authorizedChannels: Map<string, typeof taskChannels.$inferSelect>,
  refusedRefreshes: Map<string, ReturnType<typeof snapshotSlackCanvasChannel>>,
  knownHost?: CanvasHostTask,
): Promise<CanvasBindingHost[]> {
  const host =
    knownHost ??
    (
      await db
        .select({ task: canvasHostTaskColumns, accountId: projects.accountId })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, hostTaskId))
        .limit(1)
    )[0];
  if (!host) return [];
  const originKey = host.task.integrationOriginChannelKey;
  const candidates = [...channels].sort(
    (a, b) => Number(b.logicalKey === originKey) - Number(a.logicalKey === originKey),
  );
  const resolved: CanvasBindingHost[] = [];
  for (const candidate of candidates) {
    const snapshot = snapshotSlackCanvasChannel(candidate);
    if (isDeepStrictEqual(refusedRefreshes.get(candidate.id), snapshot)) continue;
    const generation = routing.generation;
    const authorization = await readSlackTaskChannelAuthorization(
      db,
      {
        accountId: host.accountId,
        projectId: host.task.projectId,
        channel: candidate,
      },
      routing,
    );
    if (!authorization) {
      // A refused refresh can leave the row stale. Rebuilding other authority must
      // not retry this exact denied snapshot within the same discovery scope.
      if (generation !== routing.generation) refusedRefreshes.set(candidate.id, snapshot);
      continue;
    }
    refusedRefreshes.delete(candidate.id);
    const { channel, context: source } = authorization;
    if (!["channel", "thread", "dm"].includes(channel.kind)) continue;
    const coordinates = slackCoordinatesSchema.safeParse(channel.coordinates);
    if (!coordinates.success) continue;
    const privateAuthority =
      channel.privacy === "private" && channel.ownerUserId
        ? await readSlackCanvasChannelAuthority(
            db,
            {
              taskId: hostTaskId,
              channelId: channel.id,
              actorUserId: channel.ownerUserId,
            },
            routing,
          )
        : null;
    if (channel.privacy === "private" && !privateAuthority) continue;
    const document = await readSlackRoutingBinding(
      db,
      host.accountId,
      coordinates.data.installationId,
      documentProjectId,
      routing,
    );
    if (!document?.integration.externalWorkspaceId) continue;
    const installation = (context: typeof document): SlackCanvasInstallationAuthority => ({
      accountId: host.accountId,
      projectId: context.binding.projectId,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      externalWorkspaceId: context.integration.externalWorkspaceId,
      lifecycleRevision: context.integration.lifecycleRevision,
      accessRevision: context.integration.accessRevision,
      bindingRevision: context.binding.bindingRevision,
    });
    authorizedChannels.set(channel.id, channel);
    resolved.push({
      installation: installation(document),
      sourceInstallation: installation(source),
      channel: snapshotSlackCanvasChannel(channel),
      privateAuthority,
    });
  }
  return resolved;
}

/** Automatic creation needs one live installation; reason rechecks name their exact channel. */
export async function resolveCanvasBindingHost(
  db: SyncDb,
  documentProjectId: string,
  hostTaskId: string,
  channelId?: string,
  resolution = createCanvasHostResolution(db),
): Promise<CanvasBindingHost | null> {
  const hosts = (
    await resolveCanvasBindingHosts(db, documentProjectId, hostTaskId, resolution)
  ).filter((host) => channelId === undefined || host.channel.id === channelId);
  return new Set(hosts.map((host) => host.installation.accountIntegrationId)).size === 1
    ? (hosts[0] ?? null)
    : null;
}

/**
 * Create the document's next owned binding on the integration `source`
 * resolves (see {@link CanvasBindingSource}). Nothing is created for a
 * document that is not live, a project under Canvas deletion, or a source
 * with no live integration. The generation is the document's lineage maximum
 * plus one. With `generation`, that generation is reused under a suffixed id,
 * for a binding replaced before it ever had a provider object. `carry` seeds
 * the new Slack state row.
 */
export async function provisionCanvasBinding(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    documentId: string;
    source: CanvasBindingSource;
    generation?: number;
    carry?: Readonly<CanvasBindingStatePatch>;
  }>,
): Promise<string | null> {
  const [document] = await db
    .select({
      currentRevisionId: documents.currentRevisionId,
      deletionStartedAt: projects.canvasDeletionStartedAt,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(documents.id, input.documentId),
        eq(documents.projectId, input.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (document?.deletionStartedAt !== null) return null;
  const integration = await resolveCanvasBindingIntegration(db, input.projectId, input.source);
  if (!integration) return null;
  const [lineage] = await db
    .select({ generation: max(slackCanvasBindingState.generation) })
    .from(slackCanvasBindingState)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.id, slackCanvasBindingState.bindingId),
        eq(documentBindings.projectId, slackCanvasBindingState.projectId),
      ),
    )
    .where(eq(documentBindings.documentId, input.documentId));
  const generation = input.generation ?? (lineage?.generation ?? 0) + 1;
  const providerScopeId = await resolveProviderScopeId(db, {
    id: integration.accountIntegrationId,
    accountId: integration.accountId,
    provider: integration.provider,
    displayName: integration.displayName,
    externalWorkspaceId: integration.externalWorkspaceId,
    externalWorkspaceName: integration.externalWorkspaceName,
  });
  const binding = await createOwnedBinding(db, {
    id:
      input.generation === undefined
        ? ownedBindingId(input.documentId, generation)
        : `${ownedBindingId(input.documentId, generation)}_${ulid().toLowerCase()}`,
    accountId: integration.accountId,
    projectId: input.projectId,
    documentId: input.documentId,
    accountIntegrationId: integration.accountIntegrationId,
    providerScopeId,
    projectIntegrationId: integration.projectIntegrationId,
    creationProvenance: CANVAS_MIRROR_CREATION_PROVENANCE,
    lifecycleRevision: integration.lifecycleRevision,
    projectBindingRevision: integration.projectBindingRevision,
    createdByUserId: integration.createdBy,
    desiredDocumentRevisionId: document.currentRevisionId,
  });
  if (!binding || binding.state === "removed") return null;
  await ensureCanvasBindingState(db, {
    projectId: input.projectId,
    bindingId: binding.id,
    initial: {
      generation,
      mirrorStatus: "provisioning",
      ...(input.carry ? { carry: input.carry } : {}),
    },
  });
  return binding.id;
}

// ---------------------------------------------------------------------------
// Legacy-shaped read

export type CanvasMirrorPendingKind =
  | "create"
  | "replace"
  | "rename"
  | "delete"
  | "access_set"
  | "access_delete";

/** One document's Canvas mirror in the shape the projection and e2e router read. */
export interface CanvasMirrorView {
  bindingId: string;
  bindingState: DocumentBindingState;
  generation: number;
  status: SlackCanvasMirrorStatus;
  sourceTaskId: string | null;
  /** Project integration the binding was created through. */
  integrationId: string | null;
  refId: string;
  canvasId: string | null;
  /** Granted per the access ledger of the current generation, oldest first. */
  grantedPrincipals: AccessPrincipal[];
  mirroredVersion: number | null;
  title: string | null;
  linkPending: boolean;
  pendingOperation: CanvasMirrorPendingKind | null;
  /** ISO 8601. */
  nextProbeAt: string | null;
  reason: string | null;
  unreconciledAttempts: number;
  contentAttempts: { key: string; count: number } | null;
  conversionPhase: SlackCanvasConversionPhase | null;
}

/** The binding's `reconcile` work row, with the legacy encodings. */
export interface CanvasMirrorRefreshView {
  /** ISO 8601. */
  dirtySince: string | null;
  /** ISO 8601. */
  writtenAt: string | null;
  targetVersion: number | null;
  abandon: boolean;
  /** ISO 8601. */
  nextAttemptAt: string | null;
  failureCount: number;
  /** `expiresAt` is Unix milliseconds from the database clock. */
  lease: { token: string; expiresAt: number } | null;
}

export interface CanvasMirrorRead {
  /** NULL until a mirror pass recorded the task ref, as with the legacy flag. */
  mirror: CanvasMirrorView | null;
  refresh: CanvasMirrorRefreshView | null;
}

function pendingKind(
  operation: IntegrationActionReceiptOperation | null,
  intent: "grant" | "revoke" | null,
): CanvasMirrorPendingKind | null {
  if (operation) return operation;
  if (intent === "grant") return "access_set";
  if (intent === "revoke") return "access_delete";
  return null;
}

/**
 * Canvas mirror of each document: the attached, non-removed owned binding
 * with the newest lineage generation. Detached bindings are not returned.
 */
export async function readCanvasMirrors(
  db: SyncDb,
  documentIds: readonly string[],
): Promise<Map<string, CanvasMirrorRead>> {
  const result = new Map<string, CanvasMirrorRead>();
  const rows = await attachedCanvasBindings(db, documentIds);
  const chosen = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const documentId = row.binding.documentId;
    if (documentId !== null && !chosen.has(documentId)) chosen.set(documentId, row);
  }
  if (chosen.size === 0) return result;
  const bindingIds = [...chosen.values()].map((row) => row.binding.id);
  // Sequential: a transaction runs one statement at a time.
  const details = await db
    .select({
      bindingId: documentBindings.id,
      canvasId: integrationEntities.externalId,
      sourceTaskId: documents.taskId,
      mirroredVersion: documentRevisions.version,
    })
    .from(documentBindings)
    .leftJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
      ),
    )
    .leftJoin(documents, eq(documents.id, documentBindings.documentId))
    .leftJoin(
      documentRevisions,
      and(
        eq(documentRevisions.id, documentBindings.appliedDocumentRevisionId),
        eq(documentRevisions.documentId, documentBindings.documentId),
      ),
    )
    .where(inArray(documentBindings.id, bindingIds));
  const work = await db
    .select({
      bindingId: documentBindingWork.bindingId,
      dirtySince: documentBindingWork.dirtySince,
      writtenAt: documentBindingWork.writtenAt,
      targetVersion: documentBindingWork.targetVersion,
      abandon: documentBindingWork.abandon,
      nextAttemptAt: documentBindingWork.nextAttemptAt,
      failureCount: documentBindingWork.failureCount,
      leaseToken: documentBindingWork.leaseToken,
      leaseExpiresAtMs: sql<
        string | null
      >`floor(extract(epoch from ${documentBindingWork.leaseExpiresAt}) * 1000)::bigint::text`,
    })
    .from(documentBindingWork)
    .where(
      inArray(
        documentBindingWork.id,
        bindingIds.map((id) => bindingWorkId(id, "reconcile")),
      ),
    );
  const { operations: accessOps, states: accessStates } = await readCanvasAccessEvidenceForBindings(
    db,
    bindingIds,
  );
  const systemOps = await readSystemOpsForBindings(db, bindingIds, "operation");
  const detailByBinding = new Map(details.map((row) => [row.bindingId, row]));
  const workByBinding = new Map(work.map((row) => [row.bindingId, row]));
  for (const [documentId, { binding, state }] of chosen) {
    const detail = detailByBinding.get(binding.id);
    const refreshRow = workByBinding.get(binding.id);
    const refresh: CanvasMirrorRefreshView | null = refreshRow
      ? {
          dirtySince: refreshRow.dirtySince?.toISOString() ?? null,
          writtenAt: refreshRow.writtenAt?.toISOString() ?? null,
          targetVersion: refreshRow.targetVersion,
          abandon: refreshRow.abandon,
          nextAttemptAt: refreshRow.nextAttemptAt?.toISOString() ?? null,
          failureCount: refreshRow.failureCount,
          lease:
            refreshRow.leaseToken !== null && refreshRow.leaseExpiresAtMs !== null
              ? { token: refreshRow.leaseToken, expiresAt: Number(refreshRow.leaseExpiresAtMs) }
              : null,
        }
      : null;
    if (!state?.refId) {
      result.set(documentId, { mirror: null, refresh });
      continue;
    }
    const access = accessOps.get(binding.id) ?? [];
    const granted = grantedPrincipals(access, accessStates.get(binding.id), state.generation);
    const open = [...access, ...(systemOps.get(binding.id) ?? [])]
      .filter(isOpenSystemOp)
      .sort(
        (a, b) =>
          b.receipt.createdAt.getTime() - a.receipt.createdAt.getTime() ||
          b.receipt.id.localeCompare(a.receipt.id),
      )[0];
    result.set(documentId, {
      mirror: {
        bindingId: binding.id,
        bindingState: binding.state,
        generation: state.generation,
        status: state.mirrorStatus,
        sourceTaskId: detail?.sourceTaskId ?? null,
        integrationId: binding.projectIntegrationId,
        refId: state.refId,
        canvasId: detail?.canvasId ?? state.orphanCanvasId ?? null,
        grantedPrincipals: granted.map((principal) => ({ kind: principal.kind, id: principal.id })),
        mirroredVersion: detail?.mirroredVersion ?? null,
        title: state.title,
        linkPending: state.linkPending,
        pendingOperation: open
          ? pendingKind(open.receipt.operation, open.receipt.accessIntent)
          : null,
        nextProbeAt: state.nextProbeAt?.toISOString() ?? null,
        reason: binding.failureCode,
        unreconciledAttempts: state.unreconciledAttempts,
        contentAttempts:
          state.contentAttemptsKey !== null && state.contentAttemptsCount !== null
            ? { key: state.contentAttemptsKey, count: state.contentAttemptsCount }
            : null,
        conversionPhase: state.conversionPhase,
      },
      refresh,
    });
  }
  return result;
}

export async function readCanvasMirror(db: SyncDb, documentId: string): Promise<CanvasMirrorRead> {
  return (
    (await readCanvasMirrors(db, [documentId])).get(documentId) ?? { mirror: null, refresh: null }
  );
}
