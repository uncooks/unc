import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { recheckSlackCanvasPublicationSources } from "./canvas-publication-sources";
import { CanvasDocumentOwnerChangedError } from "./canvas-document-lock";
import { CanvasLeaseLostError } from "./due-work/canvas-lease";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { requireLiveDocumentRow } from "@/server/db/live-document";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  documentBindings,
  accounts,
  documents,
  projects,
  slackCanvasPublicationDocuments,
  slackCanvasBindingState,
  integrationEntities,
  taskChannels,
  taskAttachments,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  lockBindingWorkLease,
  lockBindingAllocationDeletionFence,
  readSystemOpsForBindings,
  readCanvasAccessEvidenceForBindings,
  type AccessPrincipal,
  type BindingWorkFence,
  type SystemOp,
  type SyncDb,
} from "@/server/integrations/provider-sync-storage";
import {
  lockRoutingAuthorityFences,
  type RoutingAuthorityFence,
} from "@/server/integrations/routing/access-fence";
import type { Tx } from "@/server/task-state/tx";
import {
  slackCanvasAuthorityFences,
  slackCanvasAuthorityScopeId,
  recheckSlackCanvasChannelAuthority,
  slackCanvasChannelAuthorityMatches,
  snapshotSlackCanvasChannel,
  SlackCanvasAuthorityError,
  type SlackCanvasAuthority,
} from "./canvas-authority";
import {
  createCanvasHostResolution,
  canvasHostTaskColumns,
  hydrateCanvasHostChannels,
  resolveCanvasBindingHost,
  resolveCanvasBindingHosts,
} from "./canvas-binding-state";
import { lockCanvasTasksInTransaction } from "./canvas-lock";
import {
  canvasPublicationDemandAuthorityCurrent,
  readCanvasPublicationDemand,
  type CanvasPublicationDemand,
} from "./canvas-publication-demand";
import {
  recheckSlackCanvasPublicationSnapshot,
  slackCanvasPublicationAuthorities,
  SlackCanvasPublicationError,
} from "./canvas-publication";
import { SLACK_AUTHORITY, slackCoordinatesSchema } from "./routing-types";

import {
  canvasOperationPhysicalTarget,
  effectiveCanvasPhysicalAccess,
  type CanvasProjectedGrant,
} from "./canvas-access-effects";
import { readCanvasPhysicalOwners } from "./canvas-access-projection";

export {
  canvasOperationPhysicalTarget,
  canvasAccessOppositeWitness,
  canvasAccessWitnessMatches,
  sameCanvasPhysicalPrincipal,
} from "./canvas-access-effects";

export type CanvasEntitlementBinding = Pick<
  typeof documentBindings.$inferSelect,
  | "id"
  | "accountId"
  | "projectId"
  | "documentId"
  | "providerScopeId"
  | "accountIntegrationId"
  | "projectIntegrationId"
>;
export interface CanvasAccessReason {
  key: string;
  principal: AccessPrincipal;
  channel: typeof taskChannels.$inferSelect;
  publication: CanvasPublicationDemand | null;
  /** Existing materialization preserves document access, not authority for a new link SEND. */
  materializedPublication?: string;
  grant: boolean;
}

/** Canonically revalidated selected publications can bootstrap their exact pending root. */
export function canvasAccessReasonHasAuthorizedDestination(
  reason: Pick<CanvasAccessReason, "channel" | "publication">,
  bindingId: string,
  bindingGeneration: number | null,
): boolean {
  if (reason.channel.status === "active") return true;
  const publication = reason.publication;
  return (
    reason.channel.status === "pending" &&
    publication !== null &&
    publication.request.consumedAt !== null &&
    publication.association.appliedRevisionId !== null &&
    publication.association.appliedRevisionId === publication.demand.publicationRevisionId &&
    publication.association.bindingId === bindingId &&
    bindingGeneration !== null &&
    publication.association.bindingGeneration === bindingGeneration &&
    publication.request.selectedDestinationTaskChannelId === reason.channel.id &&
    slackCanvasChannelAuthorityMatches(
      publication.association.destination,
      snapshotSlackCanvasChannel(reason.channel),
    )
  );
}

export interface CanvasAccessEntitlements {
  documentOwnerTaskId: string | null;
  documentSourceTaskId: string | null;
  taskIds: string[];
  reasons: CanvasAccessReason[];
  desired: AccessPrincipal[];
  authorities: SlackCanvasAuthority[];
  publications: CanvasPublicationDemand[];
}
export class CanvasAccessDiscoveryChanged extends Error {}

const principalKey = (principal: AccessPrincipal) => JSON.stringify([principal.kind, principal.id]);

/** Materialization is document-scoped; withdrawing a navigation notice does not unpublish content. */
async function materializedNativePublication(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  channel: ReturnType<typeof snapshotSlackCanvasChannel>,
  associations: (typeof slackCanvasPublicationDocuments.$inferSelect)[],
): Promise<string | null> {
  const candidates = associations
    .filter(
      (association) =>
        association.materializedAt !== null &&
        association.refusalCode === null &&
        association.hostTaskId === channel.taskId &&
        association.destination.id === channel.id &&
        association.bindingId === binding.id &&
        association.appliedRevisionId !== null &&
        association.providerScopeId === binding.providerScopeId &&
        association.installation.accountIntegrationId === binding.accountIntegrationId &&
        slackCanvasChannelAuthorityMatches(association.destination, channel),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!candidates.length) return null;
  const [current] = await db
    .select({
      binding: documentBindings,
      generation: slackCanvasBindingState.generation,
      canvasId: integrationEntities.externalId,
    })
    .from(documentBindings)
    .innerJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .innerJoin(
      integrationEntities,
      eq(integrationEntities.id, documentBindings.integrationEntityId),
    )
    .where(and(eq(documentBindings.id, binding.id), eq(documentBindings.origin, "owned")));
  if (!current || current.binding.documentId !== binding.documentId) return null;
  for (const association of candidates) {
    if (association.bindingGeneration !== current.generation) continue;
    // Confirmation belongs to the document association, never its compactable transport row.
    return `${association.id}:${association.appliedRevisionId}:${current.generation}:${association.materializedAt?.toISOString()}`;
  }
  return null;
}

/** Current reasons only; retained invalid associations still contribute cleanup prelock identities. */
export async function readCanvasAccessEntitlements(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  resolution = createCanvasHostResolution(db),
): Promise<CanvasAccessEntitlements> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const generation = resolution.routing.generation;
    const current = await loadCanvasAccessEntitlements(db, binding, resolution);
    if (generation === resolution.routing.generation) return current;
  }
  throw new SlackCanvasAuthorityError();
}

async function loadCanvasAccessEntitlements(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  resolution: ReturnType<typeof createCanvasHostResolution>,
): Promise<CanvasAccessEntitlements> {
  const taskIds = new Set<string>();
  const reasons: CanvasAccessReason[] = [];
  const authorities: SlackCanvasAuthority[] = [];
  const publications: CanvasPublicationDemand[] = [];
  let documentOwnerTaskId: string | null = null;
  let documentSourceTaskId: string | null = null;
  const empty = (): CanvasAccessEntitlements => ({
    documentOwnerTaskId,
    documentSourceTaskId,
    taskIds: [...taskIds].sort(),
    reasons,
    desired: [],
    authorities,
    publications,
  });
  if (!binding.documentId || !binding.providerScopeId) return empty();
  const retained = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      and(
        eq(slackCanvasPublicationDocuments.documentId, binding.documentId),
        eq(slackCanvasPublicationDocuments.documentProjectId, binding.projectId),
        eq(slackCanvasPublicationDocuments.accountId, binding.accountId),
      ),
    );
  for (const row of retained)
    for (const id of [row.hostTaskId, row.documentOwnerTaskId, row.destination.taskId])
      if (id) taskIds.add(id);
  const [row] = await db
    .select({
      document: documents,
      deleting: projects.canvasDeletionStartedAt,
      accountDeleting: accounts.deletionStartedAt,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(documents.id, binding.documentId),
        eq(documents.projectId, binding.projectId),
        eq(projects.accountId, binding.accountId),
      ),
    )
    .limit(1);
  documentOwnerTaskId = row?.document.taskId ?? null;
  documentSourceTaskId = row?.document.sourceTaskId ?? null;
  if (row?.document.taskId) taskIds.add(row.document.taskId);
  if (row?.document.sourceTaskId) taskIds.add(row.document.sourceTaskId);
  if (row?.document.state !== "live" || row.deleting !== null || row.accountDeleting !== null)
    return empty();
  const document = requireLiveDocumentRow(row.document);
  const attachments = await db
    .select({ taskId: taskAttachments.taskId, id: taskAttachments.id })
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.documentId, document.id),
        eq(taskAttachments.sourceProjectId, document.projectId),
        eq(taskAttachments.accountId, binding.accountId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    );
  const nativeIds = new Set(attachments.map((attachment) => attachment.taskId));
  if (document.taskId) nativeIds.add(document.taskId);
  if (document.sourceTaskId) nativeIds.add(document.sourceTaskId);
  for (const id of nativeIds) taskIds.add(id);
  const nativeTasks = nativeIds.size
    ? await db
        .select({
          task: canvasHostTaskColumns,
          phase: taskStates.phase,
          outcome: taskStates.outcome,
          deleting: projects.canvasDeletionStartedAt,
        })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(inArray(tasks.id, [...nativeIds]), eq(projects.accountId, binding.accountId)))
        .orderBy(...parentFirstTaskOrder)
    : [];
  await hydrateCanvasHostChannels(
    db,
    nativeTasks.map((candidate) => candidate.task.id),
    resolution,
  );
  for (const candidate of nativeTasks) {
    if (
      candidate.deleting !== null ||
      (candidate.phase === "closed" && candidate.outcome === "abandoned")
    )
      continue;
    for (const host of await resolveCanvasBindingHosts(
      db,
      document.projectId,
      candidate.task.id,
      resolution,
      { task: candidate.task, accountId: binding.accountId },
    )) {
      if (host.channel.status !== "active") continue;
      // A Result destination is not a native source for the task's other documents.
      const publicationIdentity =
        host.channel.privacy === "public" &&
        host.channel.logicalKey !== candidate.task.integrationOriginChannelKey
          ? await materializedNativePublication(db, binding, host.channel, retained)
          : null;
      if (
        host.channel.privacy === "public" &&
        host.channel.logicalKey !== candidate.task.integrationOriginChannelKey &&
        publicationIdentity === null
      )
        continue;
      const scope = slackCanvasAuthorityScopeId({
        installation: host.sourceInstallation,
        channel: host.channel,
        actorUserId: host.privateAuthority?.actorUserId ?? "",
        actorExternalUserId: host.privateAuthority?.actorExternalUserId ?? null,
      });
      if (scope !== binding.providerScopeId) continue;
      const coordinates = slackCoordinatesSchema.safeParse(host.channel.coordinates);
      if (!coordinates.success) continue;
      const principal: AccessPrincipal | null =
        host.channel.privacy === "private"
          ? host.privateAuthority?.actorExternalUserId
            ? { kind: "user", id: host.privateAuthority.actorExternalUserId }
            : null
          : /^C[A-Z0-9]{2,}$/.test(coordinates.data.channel)
            ? { kind: "channel", id: coordinates.data.channel }
            : null;
      if (!principal) continue;
      const channel = resolution.authorizedChannels.get(host.channel.id);
      if (!channel) throw new SlackCanvasAuthorityError();
      if (host.privateAuthority) authorities.push(host.privateAuthority);
      const attachmentEpoch =
        candidate.task.id === document.taskId || candidate.task.id === document.sourceTaskId
          ? ""
          : `:${attachments.find((attachment) => attachment.taskId === candidate.task.id)?.id ?? ""}`;
      reasons.push({
        key: `native:${candidate.task.id}:${channel.id}${attachmentEpoch}${publicationIdentity ? `:publication:${publicationIdentity}` : ""}`,
        principal,
        channel,
        publication: null,
        ...(publicationIdentity ? { materializedPublication: publicationIdentity } : {}),
        grant: candidate.phase !== "closed",
      });
    }
  }
  for (const association of retained) {
    if (
      association.refusalCode !== null ||
      !association.bindingId ||
      !association.appliedRevisionId ||
      association.providerScopeId !== binding.providerScopeId ||
      association.installation.accountIntegrationId !== binding.accountIntegrationId
    )
      continue;
    const proof = await readCanvasPublicationDemand(db, {
      id: 0,
      documentId: association.documentId,
      projectId: association.documentProjectId,
      hostTaskId: association.hostTaskId,
      reason: "publish",
      publicationRequestId: association.requestId,
      publicationRevisionId: association.appliedRevisionId,
      access: true,
      createdAt: association.createdAt,
    });
    if (!proof || !(await canvasPublicationDemandAuthorityCurrent(db, proof, resolution.routing)))
      continue;
    for (const taskId of proof.sources.taskIds) taskIds.add(taskId);
    const [activated] = await db
      .select({
        origin: documentBindings.origin,
        scope: documentBindings.providerScopeId,
        documentId: documentBindings.documentId,
        generation: slackCanvasBindingState.generation,
      })
      .from(documentBindings)
      .leftJoin(
        slackCanvasBindingState,
        and(
          eq(slackCanvasBindingState.bindingId, documentBindings.id),
          eq(slackCanvasBindingState.projectId, documentBindings.projectId),
        ),
      )
      .where(eq(documentBindings.id, association.bindingId));
    if (
      activated?.origin !== "owned" ||
      activated.scope !== binding.providerScopeId ||
      activated.documentId !== binding.documentId
    )
      continue;
    const [host] = await db
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, association.hostTaskId));
    if (!host || (host.phase === "closed" && host.outcome === "abandoned")) continue;
    const [channel] = await db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, association.destination.id));
    if (
      !channel ||
      !canvasAccessReasonHasAuthorizedDestination(
        { channel, publication: proof },
        binding.id,
        activated.generation,
      )
    )
      continue;
    if (
      association.principal.kind === "channel" &&
      !/^C[A-Z0-9]{2,}$/.test(association.principal.id)
    )
      continue;
    publications.push(proof);
    authorities.push(...slackCanvasPublicationAuthorities(proof.request.snapshot));
    for (const authority of slackCanvasPublicationAuthorities(proof.request.snapshot))
      taskIds.add(authority.channel.taskId);
    reasons.push({
      key: `publication:${association.id}`,
      principal: association.principal,
      channel,
      publication: proof,
      grant: true,
    });
  }
  const desired = [
    ...new Map(
      reasons
        .filter((reason) => reason.grant)
        .map((reason) => [principalKey(reason.principal), reason.principal]),
    ).values(),
  ].sort((a, b) => principalKey(a).localeCompare(principalKey(b)));
  return {
    documentOwnerTaskId,
    documentSourceTaskId,
    taskIds: [...taskIds].sort(),
    reasons,
    desired,
    authorities,
    publications,
  };
}

/** All receipt generations/bindings for the physical Canvas, including unknown grants and open revokes. */
export async function readCanvasAccessInventory(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
) {
  const siblings = await db
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.accountId, binding.accountId),
        canvasId && binding.providerScopeId
          ? eq(documentBindings.providerScopeId, binding.providerScopeId)
          : sql`true`,
        or(
          eq(documentBindings.id, binding.id),
          binding.documentId ? eq(documentBindings.documentId, binding.documentId) : sql`false`,
        ),
      ),
    );
  const physicalOwners = canvasId
    ? await readCanvasPhysicalOwners(db, {
        accountId: binding.accountId,
        accountIntegrationId: binding.accountIntegrationId,
        providerScopeId: binding.providerScopeId,
        target: canvasId,
      })
    : undefined;
  const ids = [
    ...new Set([
      binding.id,
      ...siblings.map((row) => row.id),
      ...(physicalOwners?.bindingIds ?? []),
    ]),
  ];
  const { operations: grouped, states } = await readCanvasAccessEvidenceForBindings(db, ids);
  const content = await readSystemOpsForBindings(db, ids, "operation");
  const contentOperations = [...content.values()].flat();
  const physicalKey = (op: SystemOp) =>
    JSON.stringify([
      op.receipt.accountId,
      op.receipt.accountIntegrationId,
      op.receipt.providerScopeId,
      canvasOperationPhysicalTarget(op),
    ]);
  const physicalTargets = await db
    .select({
      bindingId: documentBindings.id,
      projectId: documentBindings.projectId,
      accountId: documentBindings.accountId,
      accountIntegrationId: documentBindings.accountIntegrationId,
      providerScopeId: documentBindings.providerScopeId,
      canvasId: integrationEntities.externalId,
      availability: integrationEntities.availability,
      bindingState: documentBindings.state,
      orphanCanvasId: slackCanvasBindingState.orphanCanvasId,
    })
    .from(documentBindings)
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .leftJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .where(inArray(documentBindings.id, ids));
  const deleted = new Set(
    contentOperations
      .filter((op) => op.status === "confirmed" && op.receipt.operation === "delete")
      .map(physicalKey),
  );
  // An exact provider-deletion observation terminalizes both rows. Binding removal
  // alone is not proof that the remote body or a possibly-sent grant disappeared.
  for (const target of physicalTargets)
    if (target.bindingState === "removed" && target.availability === "removed" && target.canvasId)
      deleted.add(
        JSON.stringify([
          target.accountId,
          target.accountIntegrationId,
          target.providerScopeId,
          target.canvasId,
        ]),
      );
  const operations = [...grouped.values()]
    .flat()
    .filter(
      (op) =>
        !deleted.has(physicalKey(op)) &&
        (!canvasId ||
          (canvasOperationPhysicalTarget(op) === canvasId &&
            op.receipt.accountId === binding.accountId &&
            op.receipt.accountIntegrationId === binding.accountIntegrationId &&
            op.receipt.providerScopeId === binding.providerScopeId)),
    );
  const physicalEntityIds = [
    ...new Set([
      ...(physicalOwners?.entityIds ?? []),
      ...operations.flatMap((op) =>
        op.receipt.integrationEntityId ? [op.receipt.integrationEntityId] : [],
      ),
    ]),
  ].sort();
  const ownerIds = new Set(
    canvasId
      ? [
          binding.id,
          ...(physicalOwners?.bindingIds ?? []),
          ...operations.flatMap((op) =>
            op.receipt.documentBindingId ? [op.receipt.documentBindingId] : [],
          ),
        ]
      : ids,
  );
  const bindings = await db
    .select()
    .from(documentBindings)
    .where(inArray(documentBindings.id, [...ownerIds]))
    .orderBy(asc(documentBindings.id));
  const authorizingBindingIds = bindings
    .filter((owner) => ["live", "provisioning"].includes(owner.state))
    .filter(
      (owner) =>
        !canvasId ||
        physicalTargets.some((row) => row.bindingId === owner.id && row.canvasId === canvasId),
    )
    .map((owner) => owner.id);
  const projected: CanvasProjectedGrant[] = [...states.values()].flatMap((state) =>
    (state.accessGrants ?? []).flatMap((grant) =>
      !deleted.has(
        JSON.stringify([
          grant.accountId,
          grant.accountIntegrationId,
          grant.providerScopeId,
          grant.target,
        ]),
      ) &&
      (!canvasId ||
        (grant.target === canvasId &&
          grant.accountId === binding.accountId &&
          grant.accountIntegrationId === binding.accountIntegrationId &&
          grant.providerScopeId === binding.providerScopeId))
        ? [{ ...grant, bindingId: state.bindingId, projectId: state.projectId }]
        : [],
    ),
  );
  const effectiveAccess = effectiveCanvasPhysicalAccess(operations, projected);
  const outstanding = effectiveAccess.flatMap((entry) => entry.grants);
  return {
    bindings,
    authorizingBindingIds,
    contentOperations,
    physicalEntityIds,
    physicalTargets: [
      ...new Map(
        [
          ...physicalTargets.flatMap((row) => {
            const target = row.canvasId ?? row.orphanCanvasId;
            return target &&
              !deleted.has(
                JSON.stringify([
                  row.accountId,
                  row.accountIntegrationId,
                  row.providerScopeId,
                  target,
                ]),
              )
              ? [{ bindingId: row.bindingId, projectId: row.projectId, canvasId: target }]
              : [];
          }),
          ...outstanding.map((grant) => ({
            bindingId: grant.bindingId,
            projectId: grant.projectId,
            canvasId: grant.target,
          })),
        ].map((target) => [JSON.stringify([target.bindingId, target.canvasId]), target]),
      ).values(),
    ],
    operations,
    effectiveAccess,
    outstanding,
    readyGrants: operations.filter(
      (op) => op.status === "ready" && op.receipt.accessIntent === "grant",
    ),
  };
}

/** Admission finalization invalidates every owner's earlier discovery, not only its host. */
async function readCanvasOwnerEntitlements<B extends CanvasEntitlementBinding>(
  db: SyncDb,
  owners: readonly B[],
  resolution: ReturnType<typeof createCanvasHostResolution>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const generation = resolution.routing.generation;
    const current: { binding: B; entitlements: CanvasAccessEntitlements }[] = [];
    for (const binding of owners)
      current.push({
        binding,
        entitlements: await readCanvasAccessEntitlements(db, binding, resolution),
      });
    if (generation === resolution.routing.generation) return current;
  }
  throw new SlackCanvasAuthorityError();
}

function reasonIdentity(reason: CanvasAccessReason) {
  const association = reason.publication?.association;
  return {
    key: reason.key,
    principal: reason.principal,
    grant: reason.grant,
    channel: snapshotSlackCanvasChannel(reason.channel),
    publication: association
      ? {
          id: association.id,
          requestId: association.requestId,
          appliedRevisionId: association.appliedRevisionId,
          bindingId: association.bindingId,
          bindingGeneration: association.bindingGeneration,
        }
      : null,
  };
}

export interface CanvasAccessLockOptions {
  workFence?: BindingWorkFence;
  /** Prepare receipt allocation before task/entity/work/document locks. */
  allocationFence?: boolean;
  additionalTaskIds?: readonly string[];
  /** Complete discovered source/destination project batch, before task/entity owners. */
  additionalProjectIds?: readonly string[];
  additionalAuthorityFences?: readonly RoutingAuthorityFence[];
  beforeChannelLocks?: (tx: Tx) => Promise<void>;
  beforeBindingLocks?: (tx: Tx) => Promise<void>;
  documentLockMode?: "share" | "update";
  canvasId?: string | null;
  /** Root caller owns rollback/retry before any earlier authority acquisition. */
  transaction?: Tx;
}

/** Canonical prefix for terminal access decisions; callback may claim receipts but performs no provider I/O. */
export async function withCanvasAccessEntitlements<T>(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  run: (
    tx: Tx,
    current: CanvasAccessEntitlements,
    inventory: Awaited<ReturnType<typeof readCanvasAccessInventory>>,
  ) => Promise<T>,
  options: CanvasAccessLockOptions = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const inventory = await readCanvasAccessInventory(db, binding, options.canvasId ?? null);
    const owners = inventory.bindings;
    const primary = owners.find((owner) => owner.id === binding.id);
    if (
      !primary ||
      primary.documentId !== binding.documentId ||
      primary.providerScopeId !== binding.providerScopeId ||
      primary.accountIntegrationId !== binding.accountIntegrationId ||
      primary.projectIntegrationId !== binding.projectIntegrationId
    )
      throw new CanvasAccessDiscoveryChanged();
    const discovery = createCanvasHostResolution(db);
    const beforeOwners = await readCanvasOwnerEntitlements(db, owners, discovery);
    const before = beforeOwners.find((owner) => owner.binding.id === binding.id)?.entitlements;
    if (!before) throw new CanvasAccessDiscoveryChanged();
    const canvasTaskIds = [
      ...new Set([
        ...beforeOwners.flatMap((owner) => owner.entitlements.taskIds),
        ...(options.additionalTaskIds ?? []),
      ]),
    ].sort();
    try {
      const allAuthorities = beforeOwners.flatMap((owner) => owner.entitlements.authorities);
      const installations = beforeOwners.flatMap((owner) =>
        owner.entitlements.publications.flatMap((proof) =>
          proof.request.snapshot.documents.map((document) => document.installation),
        ),
      );
      for (const reason of beforeOwners
        .flatMap((owner) => owner.entitlements.reasons)
        .filter((reason) => !reason.publication)) {
        const owner = beforeOwners.find((entry) => entry.entitlements.reasons.includes(reason));
        if (!owner) throw new CanvasAccessDiscoveryChanged();
        const host = await resolveCanvasBindingHost(
          db,
          owner.binding.projectId,
          reason.channel.taskId,
          reason.channel.id,
          discovery,
        );
        if (!host) throw new CanvasAccessDiscoveryChanged();
        installations.push(host.installation, host.sourceInstallation);
      }
      const acquire = async (tx: Tx) => {
        await lockCanvasTasksInTransaction(tx, canvasTaskIds);
        for (const accountId of [...new Set(owners.map((owner) => owner.accountId))].sort())
          await lockAccountDeletionAuthority(tx, accountId);
        await lockRoutingAuthorityFences(tx, [
          ...slackCanvasAuthorityFences(allAuthorities, installations),
          ...(options.additionalAuthorityFences ?? []),
          ...(options.allocationFence
            ? [
                {
                  identity: {
                    authorityKind: SLACK_AUTHORITY,
                    lockOwner: binding.accountIntegrationId ?? "",
                    projectId: binding.projectId,
                  },
                  acquire: (inner: Tx) => lockBindingAllocationDeletionFence(inner, binding),
                },
              ]
            : []),
        ]);
        const ownerProjectIds = [
          ...new Set([
            ...(options.additionalProjectIds ?? []),
            ...owners.map((owner) => owner.projectId),
            ...allAuthorities.map((authority) => authority.installation.projectId),
            ...installations.map((installation) => installation.projectId),
          ]),
        ].sort();
        if (ownerProjectIds.length)
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(inArray(projects.id, ownerProjectIds))
            .orderBy(asc(projects.id))
            .for("share");
        if (canvasTaskIds.length)
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(inArray(tasks.id, canvasTaskIds))
            .orderBy(...parentFirstTaskOrder)
            .for(TASK_ROW_LOCK);
        await options.beforeChannelLocks?.(tx);
        for (const authority of allAuthorities)
          await recheckSlackCanvasChannelAuthority(tx, authority);
        const channelIds = [
          ...new Set(
            beforeOwners.flatMap((owner) =>
              owner.entitlements.reasons.map((reason) => reason.channel.id),
            ),
          ),
        ].sort();
        if (channelIds.length)
          await tx
            .select({ id: taskChannels.id })
            .from(taskChannels)
            .where(inArray(taskChannels.id, channelIds))
            .orderBy(asc(taskChannels.id))
            .for("share");
        for (const proof of beforeOwners.flatMap((owner) => owner.entitlements.publications)) {
          await recheckSlackCanvasPublicationSources(tx, proof.sources);
          await recheckSlackCanvasPublicationSnapshot(tx, proof.request.snapshot);
        }
        // A physical entity is shared even when a second owner has no access receipt yet.
        // Lock it before bindings, and rediscover all owners after the prefix is held.
        const entityIds = [
          ...new Set([
            ...inventory.physicalEntityIds,
            ...owners.flatMap((owner) =>
              owner.integrationEntityId ? [owner.integrationEntityId] : [],
            ),
          ]),
        ].sort();
        if (entityIds.length)
          await tx
            .select({ id: integrationEntities.id })
            .from(integrationEntities)
            .where(inArray(integrationEntities.id, entityIds))
            .orderBy(asc(integrationEntities.id))
            .for("update");
        await options.beforeBindingLocks?.(tx);
        const held = await tx
          .select()
          .from(documentBindings)
          .where(
            inArray(
              documentBindings.id,
              owners.map((owner) => owner.id),
            ),
          )
          .orderBy(asc(documentBindings.id))
          .for("update");
        const bindingIdentity = (owner: typeof documentBindings.$inferSelect) => ({
          id: owner.id,
          documentId: owner.documentId,
          projectId: owner.projectId,
          providerScopeId: owner.providerScopeId,
          accountIntegrationId: owner.accountIntegrationId,
          projectIntegrationId: owner.projectIntegrationId,
          integrationEntityId: owner.integrationEntityId,
          documentBindingRevision: owner.documentBindingRevision,
          state: owner.state,
        });
        if (!isDeepStrictEqual(held.map(bindingIdentity), owners.map(bindingIdentity)))
          throw new CanvasAccessDiscoveryChanged();
        if (
          options.workFence &&
          !(await lockBindingWorkLease(tx, options.workFence, { canvasTaskIds }))
        )
          throw new CanvasLeaseLostError();
        const documentIds = [
          ...new Set(owners.flatMap((owner) => (owner.documentId ? [owner.documentId] : []))),
        ].sort();
        if (documentIds.length)
          await tx
            .select({ id: documents.id })
            .from(documents)
            .where(inArray(documents.id, documentIds))
            .orderBy(asc(documents.id))
            .for(options.documentLockMode ?? "share");
        const rediscovered = await readCanvasAccessInventory(tx, binding, options.canvasId ?? null);
        if (
          !isDeepStrictEqual(rediscovered.physicalEntityIds, inventory.physicalEntityIds) ||
          !isDeepStrictEqual(
            rediscovered.bindings.map(bindingIdentity),
            owners.map(bindingIdentity),
          )
        )
          throw new CanvasAccessDiscoveryChanged();
        const currentResolution = createCanvasHostResolution(tx);
        const currentOwners = await readCanvasOwnerEntitlements(tx, owners, currentResolution);
        for (let index = 0; index < currentOwners.length; index++) {
          const current = currentOwners[index]?.entitlements;
          const original = beforeOwners[index]?.entitlements;
          if (
            !current ||
            !original ||
            current.documentOwnerTaskId !== original.documentOwnerTaskId ||
            current.documentSourceTaskId !== original.documentSourceTaskId ||
            current.taskIds.some((id) => !canvasTaskIds.includes(id)) ||
            !isDeepStrictEqual(
              current.reasons.map(reasonIdentity),
              original.reasons.map(reasonIdentity),
            )
          )
            throw new CanvasAccessDiscoveryChanged();
        }
        const current = currentOwners.find(
          (owner) => owner.binding.id === binding.id,
        )?.entitlements;
        if (!current) throw new CanvasAccessDiscoveryChanged();
        const desired = [
          ...new Map(
            currentOwners
              .filter((owner) => rediscovered.authorizingBindingIds.includes(owner.binding.id))
              .flatMap((owner) => owner.entitlements.desired)
              .map((principal) => [principalKey(principal), principal]),
          ).values(),
        ];
        return run(tx, { ...current, desired, taskIds: canvasTaskIds }, rediscovered);
      };
      return options.transaction
        ? await acquire(options.transaction)
        : await db.transaction(acquire);
    } catch (error) {
      if (
        options.transaction ||
        !(
          error instanceof NormalWorkPreparationChangedError ||
          error instanceof CanvasAccessDiscoveryChanged ||
          error instanceof CanvasDocumentOwnerChangedError ||
          error instanceof SlackCanvasAuthorityError ||
          error instanceof SlackCanvasPublicationError
        ) ||
        attempt >= 2
      )
        throw error;
    }
  }
}

/** Shared read model for content barriers, access reconciliation, and exact-audience notice consumers. */
export async function readCanvasAccessState(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
) {
  const inventory = await readCanvasAccessInventory(db, binding, canvasId);
  const resolution = createCanvasHostResolution(db);
  const owners = await readCanvasOwnerEntitlements(
    db,
    [binding, ...inventory.bindings.filter((owner) => owner.id !== binding.id)],
    resolution,
  );
  const all = owners.map((owner) => ({ id: owner.binding.id, entitlements: owner.entitlements }));
  const entitlements = all[0]?.entitlements;
  if (!entitlements) throw new CanvasAccessDiscoveryChanged();
  return {
    entitlements: {
      ...entitlements,
      taskIds: [...new Set(all.flatMap((owner) => owner.entitlements.taskIds))].sort(),
      desired: [
        ...new Map(
          all
            .filter((owner) => inventory.authorizingBindingIds.includes(owner.id))
            .flatMap((owner) => owner.entitlements.desired)
            .map((principal) => [principalKey(principal), principal]),
        ).values(),
      ],
    },
    inventory,
  };
}

/** The same state under its canonical authority prefix, before a terminal receipt decision. */
export async function withCanvasAccessState<T>(
  db: SyncDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  run: (tx: Tx, state: Awaited<ReturnType<typeof readCanvasAccessState>>) => Promise<T>,
  options: CanvasAccessLockOptions = {},
): Promise<T> {
  return withCanvasAccessEntitlements(
    db,
    binding,
    async (tx, entitlements, inventory) => run(tx, { entitlements, inventory }),
    { ...options, canvasId },
  );
}
