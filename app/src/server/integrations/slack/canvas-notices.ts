import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  documentBindings,
  documents,
  integrationEntities,
  integrationOutbox,
  slackCanvasBindingState,
  slackCanvasPublicationDocuments,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import type { SyncDb } from "../provider-sync-storage";
import type { OutboxRow } from "../routing/registry";
import { enqueueOutboxOp } from "../outbound/enqueue";
import {
  enqueueRegisteredNoticeCleanup,
  registeredNoticeCleanupKey,
} from "../outbound/notice-cleanup";
import { OutboxError } from "../outbound/errors";
import {
  OutboundNoticeDiscoveryChanged,
  registerOutboundNoticeKind,
  type NoticeContext,
  type NoticeConfirmedOutcome,
} from "../outbound/notice-kinds";
import {
  CanvasAccessDiscoveryChanged,
  canvasAccessReasonHasAuthorizedDestination,
  readCanvasAccessState,
  withCanvasAccessState,
} from "./canvas-access-entitlements";
import {
  snapshotSlackCanvasChannel,
  slackCanvasChannelAuthorityMatches,
  slackCanvasInstallationFence,
} from "./canvas-authority";
import { createCanvasHostResolution, resolveCanvasBindingHost } from "./canvas-binding-state";
import { appendCanvasAccessDemand } from "./canvas-lifecycle";

export const CANVAS_LINK_NOTICE_KIND = "slack.canvas_link";
export const CANVAS_SYNC_NOTICE_KIND = "slack.canvas_sync";
export const CANVAS_LINK_DELETE_NOTICE_KIND = "slack.canvas_link_delete";
export type CanvasNoticeReason =
  | "canvas"
  | "capability"
  | "missing_scope"
  | "overflow"
  | "ambiguous"
  | "quarantined";
const installationSchema = z.strictObject({
  accountId: z.string(),
  projectId: z.string(),
  accountIntegrationId: z.string(),
  projectIntegrationId: z.string(),
  externalWorkspaceId: z.string().min(1),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
  bindingRevision: z.number().int(),
});
const channelSchema = z.strictObject({
  id: z.uuid(),
  taskId: z.string(),
  logicalKey: z.string(),
  provider: z.literal("slack"),
  kind: z.string(),
  coordinates: z.record(z.string(), jsonValueSchema),
  status: z.enum(["pending", "active", "closed"]),
  result: z.boolean(),
  side: z.boolean(),
  privacy: z.enum(["public", "private"]),
  ownerUserId: z.string().nullable(),
  rootGeneration: z.number().int(),
  accessRevision: z.number().int().nullable(),
  bindingRevision: z.number().int().nullable(),
});
export const canvasNoticeDataSchema = z.strictObject({
  documentId: z.string().min(1),
  actorUserId: z.string().nullable(),
  documentProjectId: z.string().min(1),
  bindingId: z.string().min(1),
  bindingGeneration: z.number().int().positive(),
  canvasId: z.string().min(1).nullable(),
  installation: installationSchema,
  channel: channelSchema,
  reasonKey: z.string().min(1),
  associationId: z.uuid().nullable(),
  requestId: z.uuid().nullable(),
  reason: z.enum(["canvas", "capability", "missing_scope", "overflow", "ambiguous", "quarantined"]),
});
export type CanvasNoticeData = z.infer<typeof canvasNoticeDataSchema>;
const deleteDataSchema = z.strictObject({ sourceOutboxId: z.uuid() });
const copy: Record<Exclude<CanvasNoticeReason, "canvas">, string> = {
  capability:
    "Canvas syncing is unavailable. Check the integration's Canvas permissions and retry.",
  missing_scope:
    "Canvas syncing needs additional Slack permissions. Update the integration and retry.",
  overflow: "Canvas syncing is unavailable because the document exceeds Slack's Canvas limits.",
  ambiguous:
    "Canvas creation could not be confirmed. Review the sync settings in unc before retrying.",
  quarantined:
    "Canvas syncing is paused because some Canvas content could not be matched safely. Open unc to review the document and restart syncing.",
};
function kindFor(data: CanvasNoticeData) {
  return data.reason === "canvas" ? CANVAS_LINK_NOTICE_KIND : CANVAS_SYNC_NOTICE_KIND;
}
function samePrincipal(a: { kind: string; id: string }, b: { kind: string; id: string }) {
  return a.kind === b.kind && a.id === b.id;
}
async function bindingFor(
  db: SyncDb,
  data: Pick<
    CanvasNoticeData,
    "bindingId" | "documentId" | "documentProjectId" | "reason" | "bindingGeneration" | "canvasId"
  > & { installation: Pick<CanvasNoticeData["installation"], "accountId"> },
) {
  const [row] = await db
    .select({
      binding: documentBindings,
      generation: slackCanvasBindingState.generation,
      canvasId: integrationEntities.externalId,
    })
    .from(documentBindings)
    .innerJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .where(
      and(
        eq(documentBindings.id, data.bindingId),
        eq(documentBindings.documentId, data.documentId),
        eq(documentBindings.projectId, data.documentProjectId),
        eq(documentBindings.accountId, data.installation.accountId),
        eq(documentBindings.origin, "owned"),
        data.reason === "canvas"
          ? eq(documentBindings.state, "live")
          : inArray(documentBindings.state, ["live", "provisioning"]),
      ),
    );
  return row &&
    row.generation === data.bindingGeneration &&
    (data.reason !== "canvas" || row.canvasId === data.canvasId)
    ? row.binding
    : null;
}
/** Validate one audience against a supplied current access snapshot. */
function authorityFromState(
  binding: NonNullable<Awaited<ReturnType<typeof bindingFor>>>,
  state: Awaited<ReturnType<typeof readCanvasAccessState>>,
  data: CanvasNoticeData,
) {
  const reason = state.entitlements.reasons.find(
    (candidate) =>
      candidate.key === data.reasonKey &&
      candidate.grant &&
      canvasAccessReasonHasAuthorizedDestination(candidate, binding.id, data.bindingGeneration) &&
      slackCanvasChannelAuthorityMatches(
        data.channel,
        snapshotSlackCanvasChannel(candidate.channel),
      ),
  );
  if (!reason) return null;
  if (reason.publication) {
    const association = reason.publication.association;
    if (
      reason.publication.request.actorUserId !== data.actorUserId ||
      association.id !== data.associationId ||
      association.requestId !== data.requestId ||
      association.bindingId !== binding.id ||
      association.bindingGeneration !== data.bindingGeneration ||
      !isDeepStrictEqual(reason.publication.request.snapshot.installation, data.installation)
    )
      return null;
  } else {
    if (!reason.channel.result) return null;
    if (data.actorUserId !== null || data.associationId !== null || data.requestId !== null)
      return null;
  }
  if (
    data.reason === "canvas" &&
    !state.inventory.effectiveAccess.some(
      (entry) =>
        entry.accountId === binding.accountId &&
        entry.accountIntegrationId === binding.accountIntegrationId &&
        entry.providerScopeId === binding.providerScopeId &&
        entry.target === data.canvasId &&
        samePrincipal(entry.principal, reason.principal) &&
        entry.confirmed,
    )
  )
    return null;
  return { binding, reason };
}

/** Delivery and withdrawal load independent authority, never enqueue-time evidence. */
async function currentAuthority(db: SyncDb, data: CanvasNoticeData) {
  const binding = await bindingFor(db, data);
  if (!binding) return null;
  const state = await readCanvasAccessState(db, binding, data.canvasId);
  const authority = authorityFromState(binding, state, data);
  if (!authority) return null;
  if (!authority.reason.publication) {
    const host = await resolveCanvasBindingHost(
      db,
      binding.projectId,
      authority.reason.channel.taskId,
      authority.reason.channel.id,
    );
    if (!host || !isDeepStrictEqual(host.sourceInstallation, data.installation)) return null;
  }
  return authority;
}

/** Shared deletion consumes the same live reason model; it never grants a replacement audience. */
export async function canvasNoticeAuthorityCurrent(
  db: SyncDb,
  data: CanvasNoticeData,
): Promise<boolean> {
  return Boolean(await currentAuthority(db, data));
}

export const readCanvasNoticeDeletionConfirmed = deleted;

/** Exact registered withdrawal only; malformed retained evidence remains unresolved. */
export async function withdrawCanvasNoticeForDeletion(tx: Tx, source: OutboxRow): Promise<boolean> {
  const parsed = canvasNoticeDataSchema.safeParse(source.payload.notice?.data);
  if (
    source.payload.notice?.kind !== CANVAS_LINK_NOTICE_KIND ||
    !parsed.success ||
    !opMatches(parsed.data, source) ||
    !source.providerMessageId
  )
    return false;
  await withdraw(tx, source);
  return true;
}
function opMatches(data: CanvasNoticeData, op: OutboxRow) {
  return (
    ["post", "create_root"].includes(op.op) &&
    isDeepStrictEqual(
      op.actor,
      data.actorUserId ? { kind: "user", userId: data.actorUserId } : { kind: "system" },
    ) &&
    op.idempotencyKey === canvasNoticeIdempotencyKey(data) &&
    op.accountId === data.installation.accountId &&
    op.projectId === data.installation.projectId &&
    op.taskId === data.channel.taskId &&
    op.channelId === data.channel.id &&
    op.subjectKind === "task_channel" &&
    op.destination.provider === "slack" &&
    op.destination.connection.provider === "slack" &&
    op.destination.connection.accountId === op.accountId &&
    op.destination.connection.connectionKey === data.installation.accountIntegrationId &&
    op.destination.logicalKey === data.channel.logicalKey &&
    op.destination.kind === data.channel.kind &&
    isDeepStrictEqual(op.destination.coordinates, data.channel.coordinates) &&
    op.payload.notice?.kind === kindFor(data) &&
    isDeepStrictEqual(op.payload.notice.data, data)
  );
}
async function storedIdentity(db: SyncDb, op: OutboxRow) {
  const [stored] = await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id));
  return stored &&
    [
      "accountId",
      "actor",
      "projectId",
      "taskId",
      "channelId",
      "subjectKind",
      "destination",
      "payload",
      "idempotencyKey",
      "op",
    ].every((key) => isDeepStrictEqual(stored[key as keyof OutboxRow], op[key as keyof OutboxRow]))
    ? stored
    : null;
}
async function deleted(
  db: SyncDb,
  source: Pick<OutboxRow, "id" | "accountId" | "providerMessageId">,
) {
  const [op] = await db
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.accountId, source.accountId),
        eq(integrationOutbox.op, "delete"),
        eq(integrationOutbox.status, "sent"),
        sql`${integrationOutbox.payload}->'notice'->>'kind' = ${CANVAS_LINK_DELETE_NOTICE_KIND}`,
        sql`${integrationOutbox.payload}->'notice'->'data'->>'sourceOutboxId' = ${source.id}`,
        sql`${integrationOutbox.payload}->>'providerMessageId' = ${source.providerMessageId}`,
      ),
    )
    .limit(1);
  return Boolean(op);
}
async function historicalDelete(tx: Tx, input: NoticeContext) {
  const data = deleteDataSchema.parse(input.data);
  const [source] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, data.sourceOutboxId));
  const parsed = canvasNoticeDataSchema.safeParse(source?.payload.notice?.data);
  const op = await storedIdentity(tx, input.op);
  if (
    source?.status !== "sent" ||
    !source.providerMessageId ||
    source.payload.notice?.kind !== CANVAS_LINK_NOTICE_KIND ||
    !parsed.success ||
    !opMatches(parsed.data, source) ||
    op?.op !== "delete" ||
    op.actor?.kind !== "system" ||
    op.idempotencyKey !== registeredNoticeCleanupKey(CANVAS_LINK_DELETE_NOTICE_KIND, source.id) ||
    !("op" in op.payload) ||
    op.payload.op !== "delete" ||
    op.payload.redactText !== undefined ||
    op.payload.providerMessageId !== source.providerMessageId
  )
    return false;
  return (
    op.accountId === source.accountId &&
    op.taskId === source.taskId &&
    op.channelId === source.channelId &&
    op.projectId === source.projectId &&
    op.subjectKind === source.subjectKind &&
    isDeepStrictEqual(op.destination, {
      ...source.destination,
      coordinates: source.receipt?.coordinates ?? source.destination.coordinates,
    })
  );
}
async function withdraw(tx: Tx, source: OutboxRow) {
  if (!source.providerMessageId || (await deleted(tx, source))) return;
  await enqueueRegisteredNoticeCleanup(tx, {
    sourceOutboxId: source.id,
    notice: { kind: CANVAS_LINK_DELETE_NOTICE_KIND, data: { sourceOutboxId: source.id } },
  });
}
async function recordLink(tx: Tx, input: NoticeContext & { outcome: NoticeConfirmedOutcome }) {
  const data = canvasNoticeDataSchema.parse(input.data);
  const source = await storedIdentity(tx, input.op);
  if (
    source?.status !== "sent" ||
    !source.providerMessageId ||
    !source.channelId ||
    source.providerMessageId !== input.outcome.providerMessageId ||
    !opMatches(data, source)
  )
    return;
  let obsolete = false;
  if (data.associationId) {
    const [association] = await tx
      .select()
      .from(slackCanvasPublicationDocuments)
      .where(eq(slackCanvasPublicationDocuments.id, data.associationId))
      .for("update");
    const matches =
      association &&
      association.requestId === data.requestId &&
      association.accountId === source.accountId &&
      association.documentId === data.documentId &&
      association.documentProjectId === data.documentProjectId &&
      association.bindingId === data.bindingId &&
      association.bindingGeneration === data.bindingGeneration &&
      association.destination.id === source.channelId;
    const receipt = { channelId: source.channelId, providerMessageId: source.providerMessageId };
    obsolete =
      !matches ||
      Boolean(association.linkReceipt && !isDeepStrictEqual(association.linkReceipt, receipt));
    if (matches && !obsolete)
      await tx
        .update(slackCanvasPublicationDocuments)
        .set({
          linkReceipt: receipt,
          materializedAt: sql`COALESCE(${slackCanvasPublicationDocuments.materializedAt}, clock_timestamp())`,
        })
        .where(eq(slackCanvasPublicationDocuments.id, association.id));
  }
  if (obsolete || !(await currentAuthority(tx, data))) await withdraw(tx, source);
  await appendCanvasAccessDemand(tx, [
    { documentId: data.documentId, projectId: data.documentProjectId },
  ]);
}
const lockedNotices = new WeakMap<Tx, Set<string>>();
const key = (data: CanvasNoticeData) => JSON.stringify(data);
let registered = false;
export function registerCanvasNotices() {
  if (registered) return;
  registered = true;
  for (const kind of [CANVAS_LINK_NOTICE_KIND, CANVAS_SYNC_NOTICE_KIND])
    registerOutboundNoticeKind({
      kind,
      payloadSchema: canvasNoticeDataSchema,
      disclosure: kind === CANVAS_LINK_NOTICE_KIND ? "result" : "content_free",
      ...(kind === CANVAS_LINK_NOTICE_KIND
        ? {
            async retainForCleanup(tx: Tx, input: NoticeContext) {
              return (
                ["sending", "unconfirmed"].includes(input.op.status) ||
                (input.op.status === "sent" && !(await deleted(tx, input.op)))
              );
            },
            async authorizeHistoricalOutcome(
              tx: Tx,
              input: NoticeContext & { purpose: "delete" | "reconcile" },
            ) {
              const data = canvasNoticeDataSchema.parse(input.data);
              const stored = await storedIdentity(tx, input.op);
              return (
                input.purpose === "reconcile" &&
                stored?.status === "unconfirmed" &&
                stored.attempts > 0 &&
                opMatches(data, stored)
              );
            },
            recordOutcome: recordLink,
            enqueueCleanup(tx: Tx, input: NoticeContext) {
              return enqueueRegisteredNoticeCleanup(tx, {
                sourceOutboxId: input.op.id,
                notice: {
                  kind: CANVAS_LINK_DELETE_NOTICE_KIND,
                  data: { sourceOutboxId: input.op.id },
                },
              });
            },
          }
        : {}),
      async rootPrelock(tx, input) {
        const data = canvasNoticeDataSchema.parse(input.data);
        const binding = await bindingFor(tx, data);
        if (!binding || !opMatches(data, input.op))
          throw new OutboxError("destination_unauthorized");
        try {
          await withCanvasAccessState(
            tx,
            binding,
            data.canvasId,
            () => Promise.resolve(undefined),
            {
              transaction: tx,
              additionalAuthorityFences: [slackCanvasInstallationFence(data.installation)],
            },
          );
        } catch (error) {
          if (error instanceof CanvasAccessDiscoveryChanged)
            throw new OutboundNoticeDiscoveryChanged();
          throw error;
        }
        const held = lockedNotices.get(tx) ?? new Set<string>();
        held.add(key(data));
        lockedNotices.set(tx, held);
      },
      async authorize(tx, input) {
        const data = canvasNoticeDataSchema.parse(input.data);
        return (
          lockedNotices.get(tx)?.has(key(data)) === true &&
          opMatches(data, input.op) &&
          Boolean(await currentAuthority(tx, data))
        );
      },
      async render(tx, input) {
        const data = canvasNoticeDataSchema.parse(input.data);
        if (data.reason !== "canvas") return { text: copy[data.reason] };
        const [document] = await tx
          .select({ title: documents.title })
          .from(documents)
          .where(eq(documents.id, data.documentId));
        // The generic Slack renderer escapes text. Only the server-built Canvas
        // URL remains linkable; a document title cannot introduce another URL.
        const title = (document?.title ?? "Canvas").replace(/(?:https?:\/\/|www\.)\S+/gi, (url) =>
          url.replaceAll(":", "[:]").replaceAll(".", "[.]"),
        );
        return {
          text: `${title}: Open live editable Canvas: https://app.slack.com/docs/${encodeURIComponent(data.installation.externalWorkspaceId)}/${encodeURIComponent(data.canvasId ?? "")}`,
        };
      },
    });
  registerOutboundNoticeKind({
    kind: CANVAS_LINK_DELETE_NOTICE_KIND,
    payloadSchema: deleteDataSchema,
    disclosure: "content_free",
    cleanupOf: CANVAS_LINK_NOTICE_KIND,
    authorizeHistoricalOutcome: historicalDelete,
    authorize: historicalDelete,
    render: () => Promise.resolve({ text: "" }),
    async recordOutcome(tx, input) {
      if (!(await historicalDelete(tx, input))) return;
      const { sourceOutboxId } = deleteDataSchema.parse(input.data);
      const [source] = await tx
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, sourceOutboxId));
      const data = canvasNoticeDataSchema.parse(source?.payload.notice?.data);
      if (data.associationId && source?.providerMessageId)
        await tx
          .update(slackCanvasPublicationDocuments)
          .set({ linkReceipt: null })
          .where(
            and(
              eq(slackCanvasPublicationDocuments.id, data.associationId),
              sql`${slackCanvasPublicationDocuments.linkReceipt}->>'channelId' = ${source.channelId}`,
              sql`${slackCanvasPublicationDocuments.linkReceipt}->>'providerMessageId' = ${source.providerMessageId}`,
            ),
          );
      await appendCanvasAccessDemand(tx, [
        { documentId: data.documentId, projectId: data.documentProjectId },
      ]);
    },
  });
}

/** One existing outbox intent per exact reason/generation; unknown posts are never re-enqueued. */
export function canvasNoticeIdempotencyKey(data: CanvasNoticeData) {
  return `canvas-notice:${createHash("sha256")
    .update(
      JSON.stringify([
        kindFor(data),
        data.bindingId,
        data.bindingGeneration,
        data.associationId ?? data.reasonKey,
        data.channel.id,
        data.channel.rootGeneration,
        data.channel.accessRevision,
        data.channel.bindingRevision,
        data.installation.accountIntegrationId,
        data.installation.lifecycleRevision,
        data.reason,
      ]),
    )
    .digest("hex")}`;
}
/** A changed authority epoch cannot duplicate an older unsettled post of this intent. */
async function previousIntentUnsettled(tx: Tx, data: CanvasNoticeData): Promise<boolean> {
  const rows = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.accountId, data.installation.accountId),
        eq(integrationOutbox.channelId, data.channel.id),
        inArray(integrationOutbox.status, ["sent", "sending", "unconfirmed"]),
        ne(integrationOutbox.idempotencyKey, canvasNoticeIdempotencyKey(data)),
        sql`${integrationOutbox.payload}->'notice'->>'kind' = ${CANVAS_LINK_NOTICE_KIND}`,
        sql`${integrationOutbox.payload}->'notice'->'data'->>'bindingId' = ${data.bindingId}`,
        sql`${integrationOutbox.payload}->'notice'->'data'->>'bindingGeneration' = ${String(data.bindingGeneration)}`,
        sql`${integrationOutbox.payload}->'notice'->'data'->>'associationId' IS NOT DISTINCT FROM ${data.associationId}`,
      ),
    );
  for (const op of rows) if (op.status !== "sent" || !(await deleted(tx, op))) return true;
  return false;
}

/**
 * True when current required notice obligations are complete, including none.
 * This does not prove historical remote delivery or absence.
 */
export async function enqueueCanvasNotices(
  db: AppDb,
  input: {
    bindingId: string;
    generation: number;
    canvasId: string | null;
    reason: CanvasNoticeReason;
  },
): Promise<boolean> {
  const [binding] = await db
    .select()
    .from(documentBindings)
    .where(eq(documentBindings.id, input.bindingId));
  if (!binding?.documentId) return false;
  const documentId = binding.documentId;
  return withCanvasAccessState(db, binding, input.canvasId, async (tx, state) => {
    const reasons = state.entitlements.reasons.filter(
      (reason) =>
        !reason.materializedPublication &&
        (Boolean(reason.publication) ||
          !state.entitlements.reasons.some(
            (other) => other.publication && other.channel.id === reason.channel.id,
          )) &&
        (Boolean(reason.publication) || reason.channel.result) &&
        reason.grant &&
        canvasAccessReasonHasAuthorizedDestination(reason, binding.id, input.generation) &&
        (!reason.publication ||
          (reason.publication.association.bindingId === binding.id &&
            reason.publication.association.bindingGeneration === input.generation)),
    );
    if (!reasons.length) return true;
    // The canonical prefix is held; this read also fences the Canvas generation/entity.
    const currentBinding = await bindingFor(tx, {
      bindingId: binding.id,
      documentId,
      documentProjectId: binding.projectId,
      installation: { accountId: binding.accountId },
      bindingGeneration: input.generation,
      canvasId: input.canvasId,
      reason: input.reason,
    });
    if (!currentBinding) return false;
    // Outbox enqueue changes no Canvas authority. Share only this callback's resolution.
    const resolution = createCanvasHostResolution(tx);
    let noticeComplete = true;
    for (const reason of reasons) {
      const host = reason.publication
        ? null
        : await resolveCanvasBindingHost(
            tx,
            binding.projectId,
            reason.channel.taskId,
            reason.channel.id,
            resolution,
          );
      // Admission can finalize a rebind. Rebuild locked state rather than mix epochs.
      if (resolution.routing.generation !== 0) throw new CanvasAccessDiscoveryChanged();
      const installation =
        reason.publication?.request.snapshot.installation ?? host?.sourceInstallation;
      if (!installation) {
        noticeComplete = false;
        continue;
      }
      const data = canvasNoticeDataSchema.parse({
        documentId: binding.documentId,
        actorUserId: reason.publication?.request.actorUserId ?? null,
        documentProjectId: binding.projectId,
        bindingId: binding.id,
        bindingGeneration: input.generation,
        canvasId: input.canvasId,
        installation,
        channel: snapshotSlackCanvasChannel(reason.channel),
        reasonKey: reason.key,
        associationId: reason.publication?.association.id ?? null,
        requestId: reason.publication?.request.id ?? null,
        reason: input.reason,
      });
      if (
        !authorityFromState(currentBinding, state, data) ||
        (data.reason === "canvas" && (await previousIntentUnsettled(tx, data)))
      ) {
        noticeComplete = false;
        continue;
      }
      const op = await enqueueOutboxOp(tx, {
        subject: { taskId: reason.channel.taskId, channelId: reason.channel.id },
        op: "post",
        payload: {
          op: "post",
          text: data.reason === "canvas" ? "Live editable Canvas" : copy[data.reason],
          notice: { kind: kindFor(data), data },
        },
        actor: data.actorUserId ? { kind: "user", userId: data.actorUserId } : { kind: "system" },
        idempotencyKey: canvasNoticeIdempotencyKey(data),
      });
      if (
        op.status !== "sent" ||
        !op.providerMessageId ||
        (data.reason === "canvas" && (await deleted(tx, op)))
      )
        noticeComplete = false;
    }
    return noticeComplete;
  });
}

/** Logical withdrawal uses retained confirmed post identity, independent of current send eligibility. */
export async function reconcileCanvasNoticeWithdrawals(
  db: AppDb,
  bindingId: string,
): Promise<void> {
  const rows = await db
    .select()
    .from(integrationOutbox)
    .where(
      and(
        sql`${integrationOutbox.payload}->'notice'->>'kind' = ${CANVAS_LINK_NOTICE_KIND}`,
        sql`${integrationOutbox.payload}->'notice'->'data'->>'bindingId' = ${bindingId}`,
        eq(integrationOutbox.status, "sent"),
      ),
    );
  for (const source of rows) {
    const parsed = canvasNoticeDataSchema.safeParse(source.payload.notice?.data);
    if (!parsed.success || (await currentAuthority(db, parsed.data))) continue;
    await db.transaction(async (tx) => {
      if (source.taskId)
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, source.taskId))
          .for(TASK_ROW_LOCK);
      if (source.channelId)
        await tx
          .select({ id: taskChannels.id })
          .from(taskChannels)
          .where(eq(taskChannels.id, source.channelId))
          .for("update");
      const [live] = await tx
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, source.id))
        .for("update");
      if (live?.status === "sent" && !(await currentAuthority(tx, parsed.data)))
        await withdraw(tx, live);
    });
  }
}

/** Confirmation evidence only; callers separately prove current audience/access eligibility. */
export async function readConfirmedCanvasLinkReceipt(db: SyncDb, associationId: string) {
  const [association] = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(eq(slackCanvasPublicationDocuments.id, associationId));
  if (!association?.linkReceipt || association.linkReceipt.channelId !== association.destination.id)
    return null;
  const rows = await db
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.accountId, association.accountId),
        eq(integrationOutbox.channelId, association.linkReceipt.channelId),
        eq(integrationOutbox.providerMessageId, association.linkReceipt.providerMessageId),
        eq(integrationOutbox.status, "sent"),
        sql`${integrationOutbox.payload}->'notice'->>'kind' = ${CANVAS_LINK_NOTICE_KIND}`,
      ),
    );
  for (const op of rows) {
    const parsed = canvasNoticeDataSchema.safeParse(op.payload.notice?.data);
    if (
      parsed.success &&
      parsed.data.associationId === association.id &&
      parsed.data.requestId === association.requestId &&
      parsed.data.documentId === association.documentId &&
      parsed.data.documentProjectId === association.documentProjectId &&
      parsed.data.bindingId === association.bindingId &&
      parsed.data.bindingGeneration === association.bindingGeneration &&
      opMatches(parsed.data, op) &&
      !(await deleted(db, op))
    )
      return {
        outboxId: op.id,
        ...association.linkReceipt,
        documentId: parsed.data.documentId,
        documentProjectId: parsed.data.documentProjectId,
        bindingId: parsed.data.bindingId,
        bindingGeneration: parsed.data.bindingGeneration,
        canvasId: parsed.data.canvasId,
        destinationAccountIntegrationId: parsed.data.installation.accountIntegrationId,
      };
  }
  return null;
}
