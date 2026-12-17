import { unresolvedRemoteSend } from "@/server/integrations/outbound/forge-lane";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { randomUUID } from "node:crypto";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS } from "@/server/integrations/slack/client-policy";
import { PROVIDER_DISPATCH_MARGIN_MS } from "@/server/db/provider-dispatch-lease";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  prepareOutboxViewerAccess,
  createViewerPreparationCache,
  verifyViewerAccess,
  type PreparedViewerAccess,
} from "@/server/integrations/routing/viewer-access";
import { outboundDisplayName } from "@/server/integrations/outbound/display-name";
import { assertDisclosureSend } from "@/server/integrations/outbound/disclosure-grants";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  integrationInboxDeliveries,
  integrationDisclosureGrants,
  integrationOutbox,
  projectLoops,
  projectLoopRevisions,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import type { TaskChannelViewer } from "@/server/integrations/outbound/channel-read";
import {
  outboxViewerVisibility,
  outboxViewerVisibilitySql,
} from "@/server/integrations/outbound/operation-read";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDb } from "@/server/db/client";
import { getProjectForUser, assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  OutboxError,
  outboxCallerBoundary,
  type OutboxErrorCode,
} from "@/server/integrations/outbound/errors";
import {
  acquireOutboxSendAuthority,
  finalizeOutboxSendAuthority,
  prepareOutboxAccountAuthority,
  outboundSpec,
  normalizeOutboxErrorCode,
  readOutboundDestination,
  prepareOutboxSendEvidence,
  type PreparedSendEvidence,
} from "@/server/integrations/outbound/processor";
import { dismissOutboxRoot } from "@/server/integrations/outbound/roots";
import { getIntegrationProvider, type OutboxRow } from "@/server/integrations/routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { retireOutboxOperation } from "@/server/integrations/outbound/retired-operations";
import { retryExternalOutboxFailures } from "@/server/integrations/outbound/external-failure";

const opInput = z.strictObject({ opId: z.uuid() });
const retryableCodes = new Set([
  "external_cause_blocked",
  "not_sent",
  "rate_limited",
  "retry_exhausted",
  "prepare_failed",
  "prepare_timeout",
  "provider_rejected",
  "destination_unauthorized",
  "destination_revoked",
  "destination_disabled",
  "ssrf_refused",
  "redirect_refused",
]);
function retryableFailure(op: OutboxRow): boolean {
  const code = op.lastErrorCode ?? "";
  if (retryableCodes.has(code)) return true;
  const spec = outboundSpec(op);
  return Boolean(
    spec?.prepareSend && (code === "destination_deleted" || spec.errorCodes?.includes(code)),
  );
}
async function authorize(db: AppDb, userId: string, projectId: string, write = false) {
  const project = await getProjectForUser(db, userId, projectId);
  if (write) await assertAdminOfAccount(db, userId, project.accountId);
  return project;
}
async function find(db: AppDb, userId: string, id: string, write = false) {
  const [op] = await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, id));
  if (
    !op?.projectId ||
    op.subjectKind === "connection_user" ||
    op.subjectKind === "connection_identity"
  )
    throw new TRPCError({ code: "NOT_FOUND", message: "Outbound operation not found" });
  const project = await authorize(db, userId, op.projectId).catch((error) => {
    if (error instanceof TRPCError && error.code === "NOT_FOUND")
      throw new TRPCError({ code: "NOT_FOUND", message: "Outbound operation not found" });
    throw error;
  });
  const prepared = await prepareOutboxVisibility(db, [op], userId);
  const visibility = await db.transaction(async (tx) => {
    const access = await verifyOutboxVisibility(tx, prepared);
    if (access.denied.has(op.id)) return "hidden";
    return outboxViewerVisibility(
      tx,
      { accountId: project.accountId, projectId: project.id, userId },
      op,
      access.channelIds,
    );
  });
  if (visibility !== "visible")
    throw new TRPCError({ code: "NOT_FOUND", message: "Outbound operation not found" });
  if (write) await assertAdminOfAccount(db, userId, project.accountId);
  return op;
}
function safeErrorCode(op: OutboxRow, code: string | null) {
  if (!code) return null;
  if (
    [
      "not_sent",
      "rate_limited",
      "prepare_failed",
      "prepare_timeout",
      "ambiguous",
      "lease_expired",
    ].includes(code)
  )
    return code;
  return normalizeOutboxErrorCode(op, code, "provider_rejected");
}
const operationLabels: Record<OutboxRow["op"], string> = {
  create_root: "Create conversation",
  closure_notice: "Link to the continued private thread",
  post: "Post message",
  update: "Update message",
  delete: "Delete message",
  reaction: "Update reaction",
  status: "Update status",
  upload: "Upload file",
  result_card: "Result card",
  callback: "Delivery callback",
  identity_prompt: "Identity prompt",
  user_notice: "User notice",
  open_private_channel: "Open private conversation",
  unfurl: "Unfurl preview",
};
function summary(op: OutboxRow) {
  const spec = outboundSpec(op);
  return {
    id: op.id,
    taskId: op.taskId,
    deliveryId: op.deliveryId,
    channelId: op.channelId,
    op: op.op,
    operationLabel: operationLabels[op.op],
    providerLabel: getIntegrationProvider(op.destination.provider).label ?? "Integration",
    status: op.status,
    channelLabel: "Destination",
    lastErrorCode: safeErrorCode(op, op.lastErrorCode),
    reconcileLastErrorCode: safeErrorCode(op, op.reconcileLastErrorCode),
    createdAt: op.createdAt,
    updatedAt: op.updatedAt,
    sentAt: op.sentAt,
    resolution: op.resolution,
    resolvedAt: op.resolvedAt,
    resendCount: op.resendCount,
    actions: {
      retry:
        !unresolvedRemoteSend(op) &&
        (op.status === "failed" ||
          (op.status === "unconfirmed" &&
            ((Boolean(op.disclosureGrantId) && op.op === "delete") || op.op === "unfurl"))) &&
        op.resolution !== "dismissed" &&
        (retryableFailure(op) ||
          (Boolean(op.disclosureGrantId) && op.op === "delete") ||
          op.op === "unfurl"),
      checkIfSent:
        op.status === "unconfirmed" && op.resolution !== "dismissed" && Boolean(spec?.reconcile),
      resend:
        !unresolvedRemoteSend(op) &&
        !op.disclosureGrantId &&
        op.op !== "unfurl" &&
        op.status === "unconfirmed" &&
        op.resolution !== "dismissed",
      dismiss:
        !unresolvedRemoteSend(op) &&
        !op.disclosureGrantId &&
        op.op !== "unfurl" &&
        ["unconfirmed", "failed"].includes(op.status) &&
        op.resolution !== "dismissed",
    },
  };
}
async function prepareOutboxVisibility(db: AppDb, ops: OutboxRow[], userId: string) {
  const cache = createViewerPreparationCache();
  const prepared = new Map<string, PreparedViewerAccess>();
  for (const op of ops) prepared.set(op.id, await prepareOutboxViewerAccess(db, op, userId, cache));
  return prepared;
}
async function verifyOutboxVisibility(tx: Tx, prepared: Map<string, PreparedViewerAccess>) {
  const denied = new Set<string>();
  const channelIds = new Set<string>();
  for (const [id, access] of prepared) {
    if (!(await verifyViewerAccess(tx, access))) {
      denied.add(id);
      continue;
    }
    for (const scope of access.scopes)
      if ("channel" in scope.input) channelIds.add(scope.input.channel.id);
  }
  return { denied, channelIds: [...channelIds] };
}
async function viewerSummary(
  tx: Tx,
  op: OutboxRow,
  viewer: TaskChannelViewer,
  access: Awaited<ReturnType<typeof verifyOutboxVisibility>>,
) {
  if (access.denied.has(op.id)) return null;
  const visibility = await outboxViewerVisibility(tx, viewer, op, access.channelIds);
  if (visibility === "hidden") return null;
  const item = summary(op);
  if (visibility === "redacted")
    return {
      ...item,
      taskId: null,
      channelId: null,
      deliveryId: null,
      channelLabel: "Private channel",
      actions: { retry: false, resend: false, dismiss: false, checkIfSent: false },
    };
  const channelLabel = await outboundDisplayName(tx, {
    accountId: op.accountId,
    projectId: op.projectId,
    provider: op.destination.provider,
    kind: op.destination.kind,
    coordinates: op.destination.coordinates,
  });
  let operationLabel = item.operationLabel;
  if (op.disclosureGrantId && op.op === "delete") {
    const [grant] = await tx
      .select({ purpose: integrationDisclosureGrants.purpose })
      .from(integrationDisclosureGrants)
      .where(eq(integrationDisclosureGrants.id, op.disclosureGrantId));
    operationLabel =
      grant?.purpose === "summary"
        ? "Removing a revoked summary"
        : "Removing a revoked shared message";
  }
  return { ...item, channelLabel, operationLabel };
}
type RepairAction = "retry" | "checkIfSent" | "resend" | "dismiss";
const REPAIR_VERB: Record<RepairAction, string> = {
  retry: "retried",
  checkIfSent: "checked",
  resend: "resent",
  dismiss: "dismissed",
};

/** The row's current status (and resolution), read after a refusal so the copy names it. */
async function currentRepairState(db: AppDb, op: OutboxRow): Promise<string> {
  try {
    const [row] = await db
      .select({ status: integrationOutbox.status, resolution: integrationOutbox.resolution })
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, op.id));
    if (!row) return "no longer exists";
    return row.resolution ? `is ${row.status} (${row.resolution})` : `is ${row.status}`;
  } catch (error) {
    console.warn("[integrationOutbox] refusal state read failed:", error);
    return `was ${op.status}`;
  }
}

async function outboxRefusalMessage(
  db: AppDb,
  op: OutboxRow,
  action: RepairAction,
  code: OutboxErrorCode,
): Promise<string> {
  const subject = `Delivery ${op.id} (${op.op})`;
  const verb = REPAIR_VERB[action];
  switch (code) {
    case "operation_not_retryable":
      return `${subject} cannot be ${verb}: it ${await currentRepairState(db, op)}`;
    case "lease_lost":
      return `${subject} cannot be ${verb} now: another repair or delivery worker holds it (it ${await currentRepairState(db, op)})`;
    case "stale_resolution":
      return `${subject} was resolved meanwhile: it ${await currentRepairState(db, op)}`;
    case "operation_not_found":
      return `${subject} no longer exists`;
    case "destination_unauthorized":
      return `${subject} cannot be ${verb}: you no longer have access to its destination`;
    case "disclosure_revoked":
      return `${subject} cannot be ${verb}: its sharing permission was revoked`;
    case "channel_not_found":
      return `${subject} cannot be ${verb}: its destination channel was not found`;
    case "channel_closed":
      return `${subject} cannot be ${verb}: its destination channel is closed`;
    case "channel_not_postable":
      return `${subject} cannot be ${verb}: its destination channel does not accept posts`;
    case "root_dismissed":
      return `${subject} cannot be ${verb}: the thread root it replies to was dismissed`;
    case "root_failed":
      return `${subject} cannot be ${verb}: the thread root it replies to failed to send`;
    case "unsupported_op":
      return `${subject} cannot be ${verb}: ${op.op} operations are not supported for this destination`;
    case "invalid_payload":
      return `${subject} cannot be ${verb}: its stored payload no longer validates`;
    case "invalid_text":
      return `${subject} cannot be ${verb}: its text cannot be stored`;
    case "outbox_failed":
      return `${subject} could not be ${verb} because of a server error`;
  }
}

async function checked<T>(
  db: AppDb,
  op: OutboxRow,
  action: RepairAction,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await outboxCallerBoundary(work);
  } catch (error) {
    if (error instanceof OutboxError)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: await outboxRefusalMessage(db, op, action, error.code),
      });
    throw error;
  }
}

/** Disclosure-grant cleanup and link unfurls have no resend or dismiss path. */
function assertResendableKind(op: OutboxRow, action: "resend" | "dismiss"): void {
  if (op.disclosureGrantId)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Delivery ${op.id} (${op.op}) carries a disclosure grant and cannot be ${REPAIR_VERB[action]}`,
    });
  if (op.op === "unfurl")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Delivery ${op.id} is a link unfurl and cannot be ${REPAIR_VERB[action]}`,
    });
}
/** Repair preflight owns an ordinary journal claim; it cannot steal worker I/O. */
async function withRepairEvidence<T>(
  db: AppDb,
  op: OutboxRow,
  work: (claimed: OutboxRow, evidence: PreparedSendEvidence | undefined) => Promise<T>,
): Promise<T> {
  if (!outboundSpec(op)?.prepareSend) return work(op, undefined);
  const token = randomUUID();
  const reconciling = op.status === "unconfirmed";
  const claimed = await db.transaction(async (tx) => {
    await prepareOutboxAccountAuthority(tx, op);
    if (op.projectId) await lockNormalWorkProjects(tx, [op.projectId]);
    const expires = sql`clock_timestamp() + (${SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS + PROVIDER_DISPATCH_MARGIN_MS} * interval '1 millisecond')`;
    const [row] = await tx
      .update(integrationOutbox)
      .set(
        reconciling
          ? { reconcileClaimToken: token, reconcileClaimExpiresAt: expires }
          : { claimToken: token, claimExpiresAt: expires },
      )
      .where(
        and(
          eq(integrationOutbox.id, op.id),
          eq(integrationOutbox.status, op.status),
          inArray(integrationOutbox.status, ["failed", "unconfirmed"]),
          sql`${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'`,
          or(
            isNull(integrationOutbox.claimToken),
            sql`${integrationOutbox.claimExpiresAt} <= clock_timestamp()`,
          ),
          or(
            isNull(integrationOutbox.reconcileClaimToken),
            sql`${integrationOutbox.reconcileClaimExpiresAt} <= clock_timestamp()`,
          ),
        ),
      )
      .returning();
    if (!row) throw new OutboxError("lease_lost");
    return row;
  });
  try {
    let evidence: PreparedSendEvidence | undefined;
    try {
      evidence = await prepareOutboxSendEvidence(db, claimed);
    } catch {
      throw new OutboxError("destination_unauthorized");
    }
    return await work(claimed, evidence);
  } finally {
    await db
      .update(integrationOutbox)
      .set(
        reconciling
          ? { reconcileClaimToken: null, reconcileClaimExpiresAt: null }
          : { claimToken: null, claimExpiresAt: null },
      )
      .where(
        and(
          eq(integrationOutbox.id, op.id),
          eq(
            reconciling ? integrationOutbox.reconcileClaimToken : integrationOutbox.claimToken,
            token,
          ),
        ),
      );
  }
}
async function lockRepair(
  tx: Tx,
  op: OutboxRow,
  action: "send" | "reconcile" | "dismiss" = "send",
  evidence?: PreparedSendEvidence,
) {
  if (
    !op.projectId ||
    op.subjectKind === "connection_user" ||
    op.subjectKind === "connection_identity"
  )
    throw new OutboxError("destination_unauthorized");
  const destination = await readOutboundDestination(
    tx,
    op,
    action === "reconcile" ? "reconcile" : "send",
  );
  const input =
    action === "reconcile" ? { ...destination, purpose: "reconcile" as const } : destination;
  let proof: Awaited<ReturnType<typeof acquireOutboxSendAuthority>> | undefined;
  if (action !== "dismiss") {
    if (action === "reconcile" && !unresolvedRemoteSend(op))
      await lockAccountDeletionAuthority(tx, op.accountId);
    else await prepareOutboxAccountAuthority(tx, op);
    proof = await acquireOutboxSendAuthority(tx, input, evidence);
  }
  if (input.subject === "task_channel") {
    await tx.select().from(tasks).where(eq(tasks.id, input.channelRow.taskId)).for(TASK_ROW_LOCK);
    if (action === "send") await assertDisclosureSend(tx, op);
    const [channelRow] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, input.channelRow.id))
      .for("update");
    if (!channelRow) throw new OutboxError("channel_not_found");
    if (proof) await finalizeOutboxSendAuthority(tx, { ...input, channelRow }, proof);
  } else if (input.subject === "task_user") {
    await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  } else if (input.subject === "pre_task")
    await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, input.deliveryId))
      .for("update");
  const [live] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, op.id))
    .for("update");
  if (!live || live.resolution === "dismissed") throw new OutboxError("stale_resolution");
  if (action !== "reconcile" && unresolvedRemoteSend(live))
    throw new OutboxError("operation_not_retryable");
  if (evidence) {
    const token = op.status === "unconfirmed" ? op.reconcileClaimToken : op.claimToken;
    const liveToken = op.status === "unconfirmed" ? live.reconcileClaimToken : live.claimToken;
    const expiryColumn =
      op.status === "unconfirmed"
        ? integrationOutbox.reconcileClaimExpiresAt
        : integrationOutbox.claimExpiresAt;
    const [lease] = await tx
      .select({ active: sql<boolean>`${expiryColumn} > clock_timestamp()` })
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, op.id));
    if (!token || liveToken !== token || lease?.active !== true)
      throw new OutboxError("lease_lost");
  }
  return live;
}
export const integrationOutboxRouter = router({
  listForLoop: protectedProcedure
    .input(
      z.strictObject({
        loopId: z.uuid(),
        direction: z.literal("forward").optional(),
        cursor: z.object({ createdAt: z.date(), id: z.uuid() }).optional(),
        limit: z.int().min(1).max(100).default(50),
      }),
    )
    .query(async ({ ctx, input }) => {
      const [loop] = await ctx.db
        .select()
        .from(projectLoops)
        .where(and(eq(projectLoops.id, input.loopId), isNull(projectLoops.deletedAt)));
      if (!loop) throw new TRPCError({ code: "NOT_FOUND", message: "Loop not found" });
      const project = await authorize(ctx.db, ctx.session.user.id, loop.projectId);
      const taskIds = ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, tasks.loopRevisionId))
        .where(eq(projectLoopRevisions.loopId, loop.id));
      const channelIds = ctx.db
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, taskChannels.loopRevisionId))
        .where(eq(projectLoopRevisions.loopId, loop.id));
      const deliveryIds = ctx.db
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .innerJoin(
          projectLoopRevisions,
          eq(projectLoopRevisions.id, integrationInboxDeliveries.selectedRevisionId),
        )
        .where(eq(projectLoopRevisions.loopId, loop.id));
      const rows = await ctx.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            or(
              inArray(integrationOutbox.taskId, taskIds),
              inArray(integrationOutbox.deliveryId, deliveryIds),
              inArray(integrationOutbox.channelId, channelIds),
            ),
            input.cursor
              ? sql`(${integrationOutbox.createdAt}, ${integrationOutbox.id}) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(integrationOutbox.createdAt), desc(integrationOutbox.id));
      const prepared = await prepareOutboxVisibility(ctx.db, rows, ctx.session.user.id);
      return ctx.db.transaction(async (tx) => {
        const access = await verifyOutboxVisibility(tx, prepared);
        const visibleRows = rows.length
          ? await tx
              .select()
              .from(integrationOutbox)
              .where(
                and(
                  inArray(
                    integrationOutbox.id,
                    rows.filter((op) => !access.denied.has(op.id)).map((op) => op.id),
                  ),
                  outboxViewerVisibilitySql(
                    {
                      accountId: project.accountId,
                      projectId: project.id,
                      userId: ctx.session.user.id,
                    },
                    access.channelIds,
                  ),
                ),
              )
              .orderBy(desc(integrationOutbox.createdAt), desc(integrationOutbox.id))
              .limit(input.limit)
          : [];
        const result: NonNullable<Awaited<ReturnType<typeof viewerSummary>>>[] = [];
        for (const op of visibleRows) {
          const item = await viewerSummary(
            tx,
            op,
            {
              accountId: project.accountId,
              projectId: project.id,
              userId: ctx.session.user.id,
            },
            access,
          );
          if (item) result.push(item);
        }
        return result;
      });
    }),
  retry: protectedProcedure.input(opInput).mutation(async ({ ctx, input }) => {
    const op = await find(ctx.db, ctx.session.user.id, input.opId, true);
    return checked(ctx.db, op, "retry", async () => {
      if (unresolvedRemoteSend(op)) throw new OutboxError("operation_not_retryable");
      const retired = await retireOutboxOperation(ctx.db, op);
      if (retired) return summary(retired);
      const viewerAccess = await prepareOutboxViewerAccess(ctx.db, op, ctx.session.user.id);
      if (op.status === "unconfirmed")
        return ctx.db.transaction(async (tx) => {
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          const live = await lockRepair(tx, op, "reconcile");
          if (unresolvedRemoteSend(live)) throw new OutboxError("operation_not_retryable");
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          if (live.status !== "unconfirmed") throw new OutboxError("operation_not_retryable");
          const [updated] = await tx
            .update(integrationOutbox)
            .set({
              reconcileDueAt: dbNow(),
              reconcileAttempts: 0,
              reconcileRetryAfter: null,
              reconcileFirstFailedAt: null,
              reconcileLastErrorCode: null,
              updatedAt: dbNow(),
            })
            .where(eq(integrationOutbox.id, live.id))
            .returning();
          if (updated) await retryExternalOutboxFailures(tx, updated);
          return updated ? summary(updated) : null;
        });
      return withRepairEvidence(ctx.db, op, (claimed, evidence) =>
        ctx.db.transaction(async (tx) => {
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          const live = await lockRepair(tx, claimed, "send", evidence);
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          const cleanup =
            (Boolean(live.disclosureGrantId) && live.op === "delete") || live.op === "unfurl";
          if (
            !(live.status === "failed" || (cleanup && live.status === "unconfirmed")) ||
            !(cleanup || retryableFailure(live))
          )
            throw new OutboxError("operation_not_retryable");
          const [updated] = await tx
            .update(integrationOutbox)
            .set({
              status: "pending",
              attempts: 0,
              retryAfter: null,
              retryFirstFailedAt: null,
              dueAt: dbNow(),
              claimToken: null,
              claimExpiresAt: null,
              lastErrorCode: null,
              updatedAt: dbNow(),
            })
            .where(eq(integrationOutbox.id, op.id))
            .returning();
          if (updated) {
            await retryExternalOutboxFailures(tx, updated);
            wakeDueWorkJobs(["integration-outbox-dispatch"]);
          }
          return updated ? summary(updated) : null;
        }),
      );
    });
  }),
  checkIfSent: protectedProcedure.input(opInput).mutation(async ({ ctx, input }) => {
    const op = await find(ctx.db, ctx.session.user.id, input.opId, true);
    return checked(ctx.db, op, "checkIfSent", async () => {
      const retired = await retireOutboxOperation(ctx.db, op);
      if (retired) return summary(retired);
      const viewerAccess = await prepareOutboxViewerAccess(ctx.db, op, ctx.session.user.id);
      return ctx.db.transaction(async (tx) => {
        if (!(await verifyViewerAccess(tx, viewerAccess)))
          throw new OutboxError("destination_unauthorized");
        const live = await lockRepair(tx, op, "reconcile");
        if (!(await verifyViewerAccess(tx, viewerAccess)))
          throw new OutboxError("destination_unauthorized");
        if (live.status !== "unconfirmed") throw new OutboxError("operation_not_retryable");
        if (!outboundSpec(live)?.reconcile) throw new OutboxError("unsupported_op");
        const [updated] = await tx
          .update(integrationOutbox)
          .set({
            reconcileDueAt: dbNow(),
            reconcileRetryAfter: null,
            reconcileAttempts: 0,
            ...(unresolvedRemoteSend(live) ? { reconcileFirstFailedAt: null } : {}),
            updatedAt: dbNow(),
          })
          .where(eq(integrationOutbox.id, op.id))
          .returning();
        return updated ? summary(updated) : null;
      });
    });
  }),
  resend: protectedProcedure.input(opInput).mutation(async ({ ctx, input }) => {
    const op = await find(ctx.db, ctx.session.user.id, input.opId, true);
    assertResendableKind(op, "resend");
    return checked(ctx.db, op, "resend", async () => {
      if (unresolvedRemoteSend(op)) throw new OutboxError("operation_not_retryable");
      const retired = await retireOutboxOperation(ctx.db, op);
      if (retired) return summary(retired);
      const viewerAccess = await prepareOutboxViewerAccess(ctx.db, op, ctx.session.user.id);
      return withRepairEvidence(ctx.db, op, (claimed, evidence) =>
        ctx.db.transaction(async (tx) => {
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          const live = await lockRepair(tx, claimed, "send", evidence);
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          if (live.status !== "unconfirmed" || live.disclosureGrantId || live.op === "unfurl")
            throw new OutboxError("operation_not_retryable");
          const [updated] = await tx
            .update(integrationOutbox)
            .set({
              status: "pending",
              resolution: "resent",
              resolvedAt: null,
              resendCount: live.resendCount + 1,
              attempts: 0,
              retryAfter: null,
              dueAt: dbNow(),
              claimToken: null,
              claimExpiresAt: null,
              reconcileDueAt: null,
              reconcileClaimToken: null,
              reconcileClaimExpiresAt: null,
              updatedAt: dbNow(),
            })
            .where(eq(integrationOutbox.id, op.id))
            .returning();
          if (updated) wakeDueWorkJobs(["integration-outbox-dispatch"]);
          return updated ? summary(updated) : null;
        }),
      );
    });
  }),
  dismiss: protectedProcedure.input(opInput).mutation(async ({ ctx, input }) => {
    const op = await find(ctx.db, ctx.session.user.id, input.opId, true);
    assertResendableKind(op, "dismiss");
    return checked(ctx.db, op, "dismiss", async () => {
      if (unresolvedRemoteSend(op)) throw new OutboxError("operation_not_retryable");
      const viewerAccess = await prepareOutboxViewerAccess(ctx.db, op, ctx.session.user.id);
      return ctx.db.transaction(async (tx) => {
        if (!(await verifyViewerAccess(tx, viewerAccess)))
          throw new OutboxError("destination_unauthorized");
        if (op.op === "create_root") {
          const status = await dismissOutboxRoot(tx, op);
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          if (status === "stale") return { id: op.id, status: "stale" as const };
        } else {
          const live = await lockRepair(tx, op, "dismiss");
          if (!(await verifyViewerAccess(tx, viewerAccess)))
            throw new OutboxError("destination_unauthorized");
          if (!["failed", "unconfirmed"].includes(live.status))
            throw new OutboxError("operation_not_retryable");
          await tx
            .update(integrationOutbox)
            .set({
              resolution: "dismissed",
              resolvedAt: dbNow(),
              dueAt: null,
              reconcileDueAt: null,
              claimToken: null,
              claimExpiresAt: null,
              reconcileClaimToken: null,
              reconcileClaimExpiresAt: null,
              updatedAt: dbNow(),
            })
            .where(eq(integrationOutbox.id, op.id));
        }
        return { id: op.id, resolution: "dismissed" as const };
      });
    });
  }),
});
