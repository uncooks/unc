import { readInstallationAuthority } from "./deletion-authority";
import {
  registerRetentionAggregateEvidence,
  bindingAuthorityColumns,
} from "@/server/engine/retention/aggregate-authority";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, not, or, sql } from "drizzle-orm";
import {
  accountIntegrations,
  canvasImportRequests,
  documentBindings,
  documentBindingWork,
  documents,
  hardDeletionRequests,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  integrationOutbox,
  projectIntegrations,
  projects,
  slackCanvasBindingState,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
  taskChannels,
  taskAttachments,
  taskSubscriptions,
  tasks,
} from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import {
  HardDeletePreparationChanged,
  type HardDeleteScope,
  type HardDeleteSettlement,
} from "@/server/engine/hard-delete";
import type { Tx } from "@/server/task-state/tx";
import { markBindingWork, type SyncDb } from "../provider-sync-storage";
import {
  canvasNoticeDataSchema,
  CANVAS_LINK_NOTICE_KIND,
  registerCanvasNotices,
  canvasNoticeAuthorityCurrent,
  withdrawCanvasNoticeForDeletion,
  readCanvasNoticeDeletionConfirmed,
} from "./canvas-notices";
import {
  canvasOperationPhysicalTarget,
  readCanvasAccessInventory,
  readCanvasAccessState,
  readCanvasAccessEntitlements,
} from "./canvas-access-entitlements";
import { appendCanvasAccessDemand } from "./canvas-lifecycle";
import { lockCanvasTasksInTransaction } from "./canvas-lock";
import { slackCanvasPublicationAuthorities } from "./canvas-publication";

const unique = (ids: readonly string[]) => [...new Set(ids)].sort();
const idsMatch = (ids: readonly string[], column: Parameters<typeof inArray>[0]) =>
  ids.length ? inArray(column, [...ids]) : sql`false`;

/** Unlocked identity discovery is repeated after the complete authority/owner prefix. */
async function discover(db: SyncDb, scope: HardDeleteScope) {
  const scopedTasks = await db
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(or(idsMatch(scope.taskIds, tasks.id), idsMatch(scope.projectIds, tasks.projectId)));
  const deletingTaskIds = unique([...scope.taskIds, ...scopedTasks.map((task) => task.id)]);
  const associations = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      or(
        idsMatch(scope.projectIds, slackCanvasPublicationDocuments.documentProjectId),
        idsMatch(deletingTaskIds, slackCanvasPublicationDocuments.hostTaskId),
        idsMatch(deletingTaskIds, slackCanvasPublicationDocuments.documentOwnerTaskId),
        idsMatch(deletingTaskIds, sql`${slackCanvasPublicationDocuments.destination}->>'taskId'`),
        idsMatch(
          scope.projectIds,
          sql`${slackCanvasPublicationDocuments.installation}->>'projectId'`,
        ),
      ),
    );
  const attachmentIds = db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(
        idsMatch(deletingTaskIds, taskAttachments.taskId),
        eq(taskAttachments.kind, "document"),
        not(taskAttachments.originPending),
      ),
    );
  const scopedDocuments = await db
    .select()
    .from(documents)
    .where(
      or(
        idsMatch(scope.projectIds, documents.projectId),
        idsMatch(deletingTaskIds, documents.taskId),
        idsMatch(deletingTaskIds, documents.sourceTaskId),
        sql`${documents.id} = ANY(ARRAY(${attachmentIds}))`,
        idsMatch(
          associations.map((row) => row.documentId),
          documents.id,
        ),
      ),
    );
  const notices = await db
    .select()
    .from(integrationOutbox)
    .where(
      and(
        sql`${integrationOutbox.payload}->'notice'->>'kind' = ${CANVAS_LINK_NOTICE_KIND}`,
        or(
          idsMatch(scope.projectIds, integrationOutbox.projectId),
          idsMatch(deletingTaskIds, integrationOutbox.taskId),
          idsMatch(
            scope.projectIds,
            sql`${integrationOutbox.payload}->'notice'->'data'->>'documentProjectId'`,
          ),
          idsMatch(
            scope.projectIds,
            sql`${integrationOutbox.payload}->'notice'->'data'->'installation'->>'projectId'`,
          ),
          idsMatch(
            [...scopedDocuments.map((row) => row.id), ...associations.map((row) => row.documentId)],
            sql`${integrationOutbox.payload}->'notice'->'data'->>'documentId'`,
          ),
        ),
      ),
    );
  const parsedNotices = notices.flatMap((op) => {
    const parsed = canvasNoticeDataSchema.safeParse(op.payload.notice?.data);
    return parsed.success ? [{ op, data: parsed.data }] : [];
  });
  const documentKeys = [
    ...new Map(
      [
        ...scopedDocuments.map((row) => ({ documentId: row.id, projectId: row.projectId })),
        ...associations.map((row) => ({
          documentId: row.documentId,
          projectId: row.documentProjectId,
        })),
        ...parsedNotices.map(({ data }) => ({
          documentId: data.documentId,
          projectId: data.documentProjectId,
        })),
      ].map((key) => [JSON.stringify(key), key]),
    ).values(),
  ];
  const primaryBindings = await db
    .select({
      binding: documentBindings,
      canvasId: integrationEntities.externalId,
      orphanCanvasId: slackCanvasBindingState.orphanCanvasId,
    })
    .from(documentBindings)
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .leftJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .where(
      or(
        idsMatch(scope.projectIds, documentBindings.projectId),
        idsMatch(
          documentKeys.map((key) => key.documentId),
          documentBindings.documentId,
        ),
        idsMatch(
          [
            ...associations.flatMap((row) => (row.bindingId ? [row.bindingId] : [])),
            ...parsedNotices.map(({ data }) => data.bindingId),
          ],
          documentBindings.id,
        ),
      ),
    );
  const bindingMap = new Map(primaryBindings.map(({ binding }) => [binding.id, binding]));
  const bindingTargets = new Map(
    primaryBindings.map((row) => [
      row.binding.id,
      unique([row.canvasId, row.orphanCanvasId].filter((id): id is string => id !== null)),
    ]),
  );
  const entityIds = new Set<string>();
  const operations = new Map<
    string,
    Awaited<ReturnType<typeof readCanvasAccessInventory>>["operations"][number]
  >();
  for (const row of primaryBindings) {
    const inventory = await readCanvasAccessInventory(
      db,
      row.binding,
      row.canvasId ?? row.orphanCanvasId,
    );
    for (const binding of inventory.bindings) bindingMap.set(binding.id, binding);
    for (const target of inventory.physicalTargets)
      bindingTargets.set(
        target.bindingId,
        unique([...(bindingTargets.get(target.bindingId) ?? []), target.canvasId]),
      );
    for (const id of inventory.physicalEntityIds) entityIds.add(id);
    for (const op of [...inventory.operations, ...inventory.contentOperations])
      operations.set(op.receipt.id, op);
  }
  const bindings = [...bindingMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const requests = associations.length
    ? await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(
          idsMatch(
            associations.map((row) => row.requestId),
            slackCanvasPublishRequests.id,
          ),
        )
    : [];
  const authorities = requests.flatMap((request) =>
    slackCanvasPublicationAuthorities(request.snapshot),
  );
  const boundDocuments = await db
    .select()
    .from(documents)
    .where(
      idsMatch(
        bindings.flatMap((binding) => (binding.documentId ? [binding.documentId] : [])),
        documents.id,
      ),
    );
  const canvasTaskIds = new Set([
    ...(scope.authorityTaskIds ?? []),
    ...deletingTaskIds,
    ...scopedDocuments.flatMap((row) =>
      [row.taskId, row.sourceTaskId].filter((id): id is string => id !== null),
    ),
    ...associations.flatMap((row) =>
      [row.hostTaskId, row.destination.taskId, row.documentOwnerTaskId].filter(
        (id): id is string => id !== null,
      ),
    ),
    ...authorities.map((authority) => authority.channel.taskId),
  ]);
  for (const document of boundDocuments) {
    if (document.taskId) canvasTaskIds.add(document.taskId);
    if (document.sourceTaskId) canvasTaskIds.add(document.sourceTaskId);
  }
  for (const binding of bindings) {
    if (binding.integrationEntityId) entityIds.add(binding.integrationEntityId);
    for (const id of (await readCanvasAccessEntitlements(db, binding)).taskIds)
      canvasTaskIds.add(id);
  }
  const channelRows = await db
    .select()
    .from(taskChannels)
    .where(idsMatch([...canvasTaskIds], taskChannels.taskId));
  const projectIds = unique(
    [
      ...scope.projectIds,
      ...(scope.authorityProjectIds ?? []),
      ...scopedTasks.map((row) => row.projectId),
      ...scopedDocuments.map((row) => row.projectId),
      ...bindings.map((row) => row.projectId),
      ...authorities.map((row) => row.installation.projectId),
      ...parsedNotices.map(({ op }) => op.projectId ?? ""),
    ].filter(Boolean),
  );
  const projectRows = await db
    .select({
      id: projects.id,
      accountId: projects.accountId,
      canvasDeletionStartedAt: projects.canvasDeletionStartedAt,
    })
    .from(projects)
    .where(idsMatch(projectIds, projects.id));
  const projectBindingRows = await db
    .select()
    .from(projectIntegrations)
    .where(
      or(
        idsMatch(scope.projectIds, projectIntegrations.projectId),
        idsMatch(
          [
            ...bindings.flatMap((row) =>
              row.projectIntegrationId ? [row.projectIntegrationId] : [],
            ),
            ...authorities.map((row) => row.installation.projectIntegrationId),
          ],
          projectIntegrations.id,
        ),
      ),
    );
  const accountInstallations = scope.accountIds?.length
    ? await db
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(idsMatch(scope.accountIds, accountIntegrations.accountId))
    : [];
  const installationIds = unique([
    ...accountInstallations.map((row) => row.id),
    ...projectBindingRows.map((row) => row.accountIntegrationId),
  ]);
  const identityKeys = [
    ...installationIds.map((id) => JSON.stringify(["installation", id])),
    ...scopedTasks.map((row) => JSON.stringify(["task", row])),
    ...[...canvasTaskIds].map((id) => JSON.stringify(["canvas-task", id])),
    ...boundDocuments.map((row) =>
      JSON.stringify(["document-owner", row.id, row.taskId, row.sourceTaskId]),
    ),
    ...scopedDocuments.map((row) =>
      JSON.stringify(["document", row.id, row.projectId, row.taskId, row.sourceTaskId]),
    ),
    ...bindings.map((row) =>
      JSON.stringify([
        "binding",
        row.id,
        row.projectId,
        row.documentId,
        row.integrationEntityId,
        row.accountIntegrationId,
        row.projectIntegrationId,
        row.providerScopeId,
        row.documentBindingRevision,
      ]),
    ),
    ...associations.map((row) =>
      JSON.stringify([
        "association",
        row.id,
        row.requestId,
        row.documentId,
        row.documentProjectId,
        row.hostTaskId,
        row.documentOwnerTaskId,
        row.destination,
        row.installation,
        row.bindingId,
        row.bindingGeneration,
      ]),
    ),
    ...notices.map((row) =>
      JSON.stringify([
        "notice",
        row.id,
        row.taskId,
        row.projectId,
        row.channelId,
        row.payload,
        row.destination,
      ]),
    ),
    ...channelRows.map((row) =>
      JSON.stringify([
        "channel",
        row.id,
        row.taskId,
        row.rootGeneration,
        row.accessRevision,
        row.bindingRevision,
        row.coordinates,
      ]),
    ),
    ...[...operations.keys()].map((id) => JSON.stringify(["operation", id])),
    ...[...entityIds].map((id) => JSON.stringify(["entity", id])),
    ...projectBindingRows.map((row) =>
      JSON.stringify(["provider", row.id, row.projectId, row.accountIntegrationId]),
    ),
  ].sort();
  return {
    deletingTaskIds,
    bindings,
    bindingTargets,
    notices,
    associations,
    scopedDocuments,
    boundDocuments,
    documentKeys,
    canvasTaskIds: unique([...canvasTaskIds]),
    channelRows,
    projectRows,
    projectBindingRows,
    accountIds: unique([
      ...(scope.accountIds ?? []),
      ...projectRows.map((row) => row.accountId),
      ...bindings.map((row) => row.accountId),
    ]),
    accountInstallations,
    installationIds,
    entityIds: unique([...entityIds]),
    operations: [...operations.values()],
    identityKeys,
  };
}

type Discovery = Awaited<ReturnType<typeof discover>>;
const preparations = new WeakMap<Tx, Discovery>();

/** Complete Canvas/account/provider prefix, before the caller's deletion graph or owners. */
export async function prepareCanvasHardDelete(tx: Tx, scope: HardDeleteScope): Promise<void> {
  const discovered = await discover(tx, scope);
  if (preparations.has(tx)) throw new HardDeletePreparationChanged();
  await lockCanvasTasksInTransaction(tx, discovered.canvasTaskIds);
  await scope.afterCanvasLocks?.(tx);
  const taskOnly = scope.projectIds.length === 0 && !scope.accountIds?.length;
  const accounts = [];
  for (const id of discovered.accountIds)
    accounts.push(await lockAccountDeletionAuthority(tx, id, taskOnly ? "key share" : "share"));
  const installationIds = discovered.installationIds;
  for (const id of installationIds) {
    const deleting =
      discovered.accountInstallations.some((row) => row.id === id) ||
      discovered.projectBindingRows.some(
        (row) => row.accountIntegrationId === id && scope.projectIds.includes(row.projectId),
      );
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id))
      .for(deleting ? "update" : taskOnly ? "key share" : "share");
  }
  for (const row of [...discovered.projectBindingRows].sort((a, b) => a.id.localeCompare(b.id)))
    await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, row.id))
      .for(scope.projectIds.includes(row.projectId) ? "update" : taskOnly ? "key share" : "share");
  for (const row of [...discovered.projectRows].sort((a, b) => a.id.localeCompare(b.id)))
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, row.id))
      .for(scope.projectIds.includes(row.id) ? "update" : taskOnly ? "key share" : "share");
  const current = await discover(tx, scope);
  if (!isDeepStrictEqual(current.identityKeys, discovered.identityKeys))
    throw new HardDeletePreparationChanged();
  if (taskOnly) {
    const installations = [];
    for (const id of installationIds) {
      const installation = await readInstallationAuthority(tx, id);
      if (!installation) throw new HardDeletePreparationChanged();
      installations.push(installation);
    }
    const bindings = [];
    for (const row of current.projectBindingRows) {
      const [binding] = await tx
        .select(bindingAuthorityColumns)
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, row.id));
      if (!binding) throw new HardDeletePreparationChanged();
      bindings.push(binding);
    }
    registerRetentionAggregateEvidence(tx, {
      accounts,
      installations,
      bindings,
    });
  }
  preparations.set(tx, current);
}

/** Expanded physical owners can outlive status/claim bookkeeping on a surviving project. */
async function hasCanvasDispatchLease(tx: Tx, current: Discovery): Promise<boolean> {
  const bindingIds = current.bindings.map((binding) => binding.id);
  const active = (column: Parameters<typeof idsMatch>[1]) => sql`${column} > clock_timestamp()`;
  const [pull] = bindingIds.length
    ? await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(
          and(
            idsMatch(bindingIds, documentBindings.id),
            active(documentBindings.providerDispatchLeaseUntil),
          ),
        )
        .limit(1)
        .for("update", { noWait: true })
    : [];
  const [work] = bindingIds.length
    ? await tx
        .select({ id: documentBindingWork.id })
        .from(documentBindingWork)
        .where(
          and(
            idsMatch(bindingIds, documentBindingWork.bindingId),
            active(documentBindingWork.providerDispatchLeaseUntil),
          ),
        )
        .limit(1)
        .for("update", { noWait: true })
    : [];
  // Includes direct mutation steps, not only the system operations in the access inventory.
  const [step] = bindingIds.length
    ? await tx
        .select({ id: integrationActionReceiptSteps.id })
        .from(integrationActionReceiptSteps)
        .innerJoin(
          integrationActionReceipts,
          eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
        )
        .where(
          and(
            idsMatch(bindingIds, integrationActionReceipts.documentBindingId),
            active(integrationActionReceiptSteps.providerDispatchLeaseUntil),
          ),
        )
        .limit(1)
        .for("update", { of: integrationActionReceiptSteps, noWait: true })
    : [];
  const [notice] = current.notices.length
    ? await tx
        .select({ id: integrationOutbox.id })
        .from(integrationOutbox)
        .where(
          and(
            idsMatch(
              current.notices.map((op) => op.id),
              integrationOutbox.id,
            ),
            active(integrationOutbox.providerDispatchLeaseUntil),
          ),
        )
        .limit(1)
        .for("update", { noWait: true })
    : [];
  const targets = current.bindings.flatMap((binding) =>
    (current.bindingTargets.get(binding.id) ?? []).map((canvasId) =>
      and(
        eq(canvasImportRequests.accountId, binding.accountId),
        eq(canvasImportRequests.accountIntegrationId, binding.accountIntegrationId ?? ""),
        eq(canvasImportRequests.canvasId, canvasId),
      ),
    ),
  );
  const [importing] =
    bindingIds.length || targets.length
      ? await tx
          .select({ id: canvasImportRequests.id })
          .from(canvasImportRequests)
          .where(
            and(
              or(idsMatch(bindingIds, canvasImportRequests.bindingId), ...targets),
              active(canvasImportRequests.providerDispatchLeaseUntil),
            ),
          )
          .limit(1)
          .for("update", { noWait: true })
      : [];
  return [pull, work, step, notice, importing].some((row) => row !== undefined);
}

/** No earlier blocking locks, no remote I/O, and no new receipt/transport ledger. */
/** Projects and accounts whose recorded deletion request carries the owner's Canvas abandonment. */
async function ownerAbandonedCanvasOwners(
  tx: Tx,
  bindings: readonly { projectId: string; accountId: string }[],
): Promise<Set<string>> {
  const ids = unique(bindings.flatMap((binding) => [binding.projectId, binding.accountId]));
  if (!ids.length) return new Set();
  const rows = await tx
    .select({ id: hardDeletionRequests.id })
    .from(hardDeletionRequests)
    .where(
      and(
        idsMatch(ids, hardDeletionRequests.id),
        eq(hardDeletionRequests.forceAbandonSlackCanvases, true),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export async function settleCanvasHardDelete(
  tx: Tx,
  scope: HardDeleteScope,
): Promise<HardDeleteSettlement> {
  let current = await discover(tx, scope);
  const prepared = preparations.get(tx);
  // Empty scopes still reach this boundary, including tasks without a Handoff.
  if (!prepared) {
    if (!current.bindings.length && !current.notices.length && !current.associations.length)
      return { status: "ready" };
    throw new HardDeletePreparationChanged();
  }
  const held = new Set(prepared.identityKeys);
  if (current.identityKeys.some((key) => !held.has(key))) throw new HardDeletePreparationChanged();
  const taskIds = current.canvasTaskIds;
  if (taskIds.length)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(idsMatch(taskIds, tasks.id))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK, { noWait: true });
  if (current.channelRows.length)
    await tx
      .select({ id: taskChannels.id })
      .from(taskChannels)
      .where(
        idsMatch(
          current.channelRows.map((row) => row.id),
          taskChannels.id,
        ),
      )
      .orderBy(asc(taskChannels.id))
      .for("update", { noWait: true });
  if (current.associations.length)
    await tx
      .select({ id: slackCanvasPublicationDocuments.id })
      .from(slackCanvasPublicationDocuments)
      .where(
        idsMatch(
          current.associations.map((row) => row.id),
          slackCanvasPublicationDocuments.id,
        ),
      )
      .orderBy(asc(slackCanvasPublicationDocuments.id))
      .for("update", { noWait: true });
  if (current.entityIds.length)
    await tx
      .select({ id: integrationEntities.id })
      .from(integrationEntities)
      .where(idsMatch(current.entityIds, integrationEntities.id))
      .orderBy(asc(integrationEntities.id))
      .for("update", { noWait: true });
  const bindingIds = current.bindings.map((row) => row.id);
  if (bindingIds.length) {
    await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(idsMatch(bindingIds, documentBindings.id))
      .orderBy(asc(documentBindings.id))
      .for("update", { noWait: true });
    await tx
      .select({ id: documentBindingWork.id })
      .from(documentBindingWork)
      .where(idsMatch(bindingIds, documentBindingWork.bindingId))
      .orderBy(asc(documentBindingWork.id))
      .for("update", { noWait: true });
  }
  const documentIds = unique([
    ...current.documentKeys.map((key) => key.documentId),
    ...current.bindings.flatMap((binding) => (binding.documentId ? [binding.documentId] : [])),
  ]);
  if (documentIds.length)
    await tx
      .select({ id: documents.id })
      .from(documents)
      .where(idsMatch(documentIds, documents.id))
      .orderBy(asc(documents.id))
      .for("update", { noWait: true });
  const receiptIds = current.operations.map((op) => op.receipt.id);
  if (receiptIds.length) {
    await tx
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(idsMatch(receiptIds, integrationActionReceipts.id))
      .orderBy(asc(integrationActionReceipts.id))
      .for("update", { noWait: true });
    await tx
      .select({ id: integrationActionReceiptSteps.id })
      .from(integrationActionReceiptSteps)
      .where(idsMatch(receiptIds, integrationActionReceiptSteps.receiptId))
      .orderBy(asc(integrationActionReceiptSteps.id))
      .for("update", { noWait: true });
  }
  if (current.notices.length)
    await tx
      .select({ id: integrationOutbox.id })
      .from(integrationOutbox)
      .where(
        idsMatch(
          current.notices.map((row) => row.id),
          integrationOutbox.id,
        ),
      )
      .orderBy(asc(integrationOutbox.id))
      .for("update", { noWait: true });
  const locked = await discover(tx, scope);
  if (locked.identityKeys.some((key) => !held.has(key))) throw new HardDeletePreparationChanged();
  current = locked;
  const closing = current.channelRows.filter((channel) =>
    current.deletingTaskIds.includes(channel.taskId),
  );
  const closingIds = closing.map((row) => row.id);
  if (closingIds.length) {
    await tx
      .select({ id: taskSubscriptions.id })
      .from(taskSubscriptions)
      .where(idsMatch(closingIds, taskSubscriptions.channelId))
      .orderBy(asc(taskSubscriptions.id))
      .for("update", { noWait: true });
    await tx
      .update(taskChannels)
      .set({ status: "closed", closedAt: dbNow() })
      .where(idsMatch(closingIds, taskChannels.id));
    await tx
      .update(taskSubscriptions)
      .set({ status: "closed", closureReason: "task_deleted", closedAt: dbNow(), expiresAt: null })
      .where(idsMatch(closingIds, taskSubscriptions.channelId));
  }
  let pending = await hasCanvasDispatchLease(tx, current);
  registerCanvasNotices();
  for (const association of current.associations) {
    const receipt = association.linkReceipt;
    if (!receipt) continue;
    const binding = current.bindings.find((row) => row.id === association.bindingId);
    const state = binding
      ? await readCanvasAccessState(
          tx,
          binding,
          current.bindingTargets.get(binding.id)?.[0] ?? null,
        )
      : null;
    if (
      state?.entitlements.reasons.some(
        (reason) => reason.grant && reason.publication?.association.id === association.id,
      )
    )
      continue;
    const source = current.notices.find((op) => {
      const parsed = canvasNoticeDataSchema.safeParse(op.payload.notice?.data);
      return (
        op.channelId === receipt.channelId &&
        op.providerMessageId === receipt.providerMessageId &&
        parsed.success &&
        parsed.data.associationId === association.id
      );
    });
    // Retained scalar evidence is not proof that an absent original post/delete ledger settled.
    if (!source || !(await readCanvasNoticeDeletionConfirmed(tx, source))) pending = true;
  }
  for (const notice of current.notices) {
    const parsed = canvasNoticeDataSchema.safeParse(notice.payload.notice?.data);
    if (!parsed.success) {
      pending = true;
      continue;
    }
    if (await canvasNoticeAuthorityCurrent(tx, parsed.data)) continue;
    if (notice.status === "pending" && !notice.providerMessageId && !notice.receipt) {
      await tx
        .update(integrationOutbox)
        .set({
          status: "failed",
          lastErrorCode: "deletion_started",
          claimToken: null,
          claimExpiresAt: null,
          updatedAt: dbNow(),
        })
        .where(and(eq(integrationOutbox.id, notice.id), eq(integrationOutbox.status, "pending")));
    } else if (notice.status === "sent") {
      if (!(await readCanvasNoticeDeletionConfirmed(tx, notice))) {
        await withdrawCanvasNoticeForDeletion(tx, notice);
        pending = true;
      }
    } else if (
      notice.status === "sending" ||
      notice.status === "unconfirmed" ||
      notice.providerMessageId ||
      notice.receipt
    )
      pending = true;
    // Failed/rejected and superseded are durable known-unsent outcomes, not an absence lookup.
  }
  const abandoning = await ownerAbandonedCanvasOwners(tx, current.bindings);
  for (const binding of current.bindings) {
    const operations = current.operations.filter(
      (op) => op.receipt.documentBindingId === binding.id,
    );
    const targets = unique([
      ...(current.bindingTargets.get(binding.id) ?? []),
      ...operations
        .filter((op) => Boolean(op.receipt.accessKey) || op.receipt.targetKind === "external")
        .map(canvasOperationPhysicalTarget),
    ]);
    let restrictive = false;
    for (const target of targets) {
      const state = await readCanvasAccessState(tx, binding, target);
      const desired = new Set(
        state.entitlements.desired.map((principal) =>
          JSON.stringify([principal.kind, principal.id]),
        ),
      );
      if (
        state.inventory.outstanding.some(
          (entry) => !desired.has(JSON.stringify([entry.kind, entry.id])),
        ) ||
        state.inventory.readyGrants.some(
          (op) => !desired.has(JSON.stringify([op.receipt.principalKind, op.receipt.principalId])),
        )
      )
        restrictive = true;
    }
    const unknown = operations.some((op) => op.status === "dispatch_unknown");
    // The owner abandoned grants cleanup could not revoke; its audit log records them.
    if (
      restrictive &&
      !unknown &&
      (abandoning.has(binding.projectId) || abandoning.has(binding.accountId))
    )
      restrictive = false;
    if (restrictive || unknown) pending = true;
    if (
      restrictive ||
      unknown ||
      current.notices.some((op) => ["sending", "unconfirmed"].includes(op.status))
    )
      for (const workKind of ["cleanup", "reconcile"] as const)
        await markBindingWork(tx, {
          projectId: binding.projectId,
          bindingId: binding.id,
          workKind,
          targetVersion:
            [...current.scopedDocuments, ...current.boundDocuments].find(
              (row) => row.id === binding.documentId,
            )?.version ?? null,
        });
  }
  if (pending) await appendCanvasAccessDemand(tx, current.documentKeys);
  return pending ? { status: "deferred", reason: "cleanup_unavailable" } : { status: "ready" };
}
