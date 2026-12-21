import { readSendAuthorityProof } from "../routing/registry";
import { forgeReplyOperation, remoteCoordinates } from "./forge-lane";
import { checkReplyAdmission } from "../forge/reply-authority";
import { remoteRoutingEvidence } from "../forge/remote-routing";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { admitExternalOutboxEnqueue, outboxEnqueueObservationSql } from "./external-failure";
import { isRegisteredNoticeCleanup, readOutboundNotice } from "./notice-kinds";
import { completeChannelStatusSnapshot } from "./status-snapshot";
import { randomUUID } from "node:crypto";
import { and, eq, getColumns } from "drizzle-orm";
import type { PgInsertBuilder, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { PgAsyncInsertHKT } from "drizzle-orm/pg-core/async";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type {
  OutboxActor,
  ConnectionUserAuthorization,
  DisclosureBinding,
  OutboxDestinationSnapshot,
  OutboxLaneRole,
  OutboxOpPayload,
  OutboxOpType,
} from "@/server/db/json-types";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  projects,
  taskChannels,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { ConnectionIdentity, OutboxRow } from "../routing/registry";
import {
  getIntegrationProvider,
  getAuthorityKind,
  assertSendAuthorityProof,
} from "../routing/registry";
import { assertJsonbSafe } from "../routing/jsonb-safe";
import type { Tx } from "@/server/task-state/tx";
import { OutboxError, outboxCallerBoundary, markOutboxBearingTx } from "./errors";
import {
  prepareTaskChannelDestinations,
  readTaskChannelDestination,
  resolveTaskChannelDestinations,
} from "../routing/channel-destinations";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import { DISCLOSURE_ROOT_REDACTION } from "./disclosure-roots";
import { authorizeDisclosureEnqueue } from "./disclosure-grants";
import { RoutingRefusal } from "../routing/settlement";

/** Common async HKT keeps selected RETURNING callable across both SQL drivers. */
function insertOutbox(
  tx: Tx,
): PgInsertBuilder<typeof integrationOutbox, PgQueryResultHKT, false, PgAsyncInsertHKT> {
  return tx.insert(integrationOutbox);
}
function outboxProjection() {
  return { ...getColumns(integrationOutbox), externalObservation: outboxEnqueueObservationSql() };
}

export type OutboxSubject =
  | {
      kind: "connection_user";
      connection: ConnectionIdentity;
      recipientProviderUserId: string;
      originChannel?: string | null;
      authorization: ConnectionUserAuthorization;
    }
  | {
      kind: "task_user";
      taskId: string;
      connection: ConnectionIdentity;
      principalUserId: string;
      recipientProviderUserId: string;
    }
  | { taskId: string; channelId: string }
  | { deliveryId: string; destination: OutboxDestinationSnapshot; projectId?: string };
export interface EnqueueOutboxInput {
  subject: OutboxSubject;
  disclosure?: DisclosureBinding;
  op: OutboxOpType;
  payload: OutboxOpPayload;
  actor: OutboxActor;
  idempotencyKey: string;
  dependsOnOpId?: string;
  lifecycleSeq?: number;
  laneRole?: OutboxLaneRole;
  rootGeneration?: number;
}
export const OUTBOX_TEXT_LIMIT = 100_000;
const text = z.string().min(1).max(OUTBOX_TEXT_LIMIT);
const result = z.object({
  status: z.enum(["completed", "cancelled", "failed"]),
  summary: text,
});
const payloadSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("closure_notice"),
    reason: z.literal("superseded"),
    successorChannelId: z.uuid(),
    successorRootGeneration: z.int().nonnegative(),
    linkAllowed: z.boolean(),
  }),
  z.strictObject({ op: z.literal("unfurl"), projectionId: z.uuid(), generation: z.int().min(1) }),
  z.object({
    op: z.literal("create_root"),
    text,
    addressedMessageIds: z.array(z.string().min(1)).optional(),
    composerRevision: z.int().nonnegative().nullable().optional(),
    offerId: z.uuid().optional(),
    breakoutIntentId: z.uuid().optional(),
  }),
  z.object({
    op: z.literal("post"),
    text,
    addressedMessageIds: z.array(z.string().min(1)).optional(),
    composerRevision: z.int().nonnegative().nullable().optional(),
    offerId: z.uuid().optional(),
    breakoutIntentId: z.uuid().optional(),
  }),
  z.object({
    op: z.literal("update"),
    providerMessageId: text,
    text,
    offerId: z.uuid().optional(),
    attemptId: z.string().min(1).optional(),
  }),
  z.object({
    op: z.literal("delete"),
    providerMessageId: text,
    redactText: z.literal(DISCLOSURE_ROOT_REDACTION).optional(),
  }),
  z.object({
    op: z.literal("reaction"),
    providerMessageId: text,
    reaction: z.string().min(1).max(128),
    remove: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("status"),
    state: z.enum(["started", "needs_input", "awaiting_review", "reopened", "closed"]),
    text: z.string().max(OUTBOX_TEXT_LIMIT),
    outcome: z.enum(["success", "abandoned", "error"]).optional(),
    snapshot: z.json().optional(),
  }),
  z.object({
    op: z.literal("upload"),
    ref: text,
    filename: text.optional(),
    text: text.optional(),
  }),
  z.discriminatedUnion("phase", [
    z.object({
      op: z.literal("result_card"),
      phase: z.literal("terminal").optional(),
      text,
      result,
      attemptId: z.string().min(1).optional(),
    }),
    z.object({
      op: z.literal("result_card"),
      phase: z.literal("review"),
      text,
      attemptId: z.string().min(1),
    }),
  ]),
  z.object({ op: z.literal("callback"), text, result: result.optional() }),
  z.strictObject({ op: z.literal("user_notice"), noticeId: z.uuid() }),
  z.strictObject({ op: z.literal("open_private_channel"), intentId: z.uuid() }),
  z.strictObject({
    op: z.literal("identity_prompt"),
    holdId: z.uuid(),
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  }),
]);
function validate(input: EnqueueOutboxInput) {
  if (input.op === "closure_notice" && input.laneRole !== "terminal")
    throw new OutboxError("invalid_payload");
  assertJsonbSafe(input.payload as JsonValue);
  if (Buffer.byteLength(JSON.stringify(input.payload), "utf8") > 1_000_000)
    throw new OutboxError("invalid_payload");
  assertJsonbSafe(input.actor);
  assertJsonbSafe(input.idempotencyKey);
  if (!input.idempotencyKey || input.idempotencyKey.length > 512)
    throw new OutboxError("invalid_payload");
  readOutboundNotice(input);
  if (!z.literal(true).optional().safeParse(input.payload.automaticResult).success)
    throw new OutboxError("invalid_payload");
  if (
    input.payload.notice &&
    ((!["post", "create_root", "update", "callback", "result_card"].includes(input.op) &&
      !isRegisteredNoticeCleanup(input)) ||
      !("taskId" in input.subject))
  )
    throw new OutboxError("invalid_payload");
  const parsed = payloadSchema.safeParse(input.payload);
  if (!parsed.success || parsed.data.op !== input.op) throw new OutboxError("invalid_payload");
}
async function existing(tx: Tx, accountId: string, key: string) {
  const [row] = await tx
    .select(outboxProjection())
    .from(integrationOutbox)
    .where(
      and(eq(integrationOutbox.accountId, accountId), eq(integrationOutbox.idempotencyKey, key)),
    );
  return row;
}
/**
 * Plain text can be the root itself. Lifecycle, file and Result card operations stay
 * distinct: a Result card is deleted when its attempt is invalidated, and the root must
 * outlive it as the channel's thread.
 */
function canCarryInputInRoot(input: EnqueueOutboxInput, lifecycle: boolean): boolean {
  return (
    !lifecycle &&
    !input.laneRole &&
    input.lifecycleSeq === undefined &&
    input.op !== "status" &&
    input.op !== "result_card" &&
    input.op !== "upload" &&
    "text" in input.payload &&
    typeof input.payload.text === "string"
  );
}

async function enqueue(tx: Tx, input: EnqueueOutboxInput, lifecycle: boolean): Promise<OutboxRow> {
  markOutboxBearingTx(tx);
  validate(input);
  if (isRegisteredNoticeCleanup(input)) throw new OutboxError("unsupported_op");
  if ("taskId" in input.subject && !("kind" in input.subject)) {
    if (
      input.op === "identity_prompt" ||
      input.op === "user_notice" ||
      input.op === "open_private_channel"
    )
      throw new OutboxError("unsupported_op");
    const subject = input.subject;
    if (input.disclosure && !["post", "result_card", "update"].includes(input.op))
      throw new OutboxError("unsupported_op");
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, subject.taskId))
      .for(TASK_ROW_LOCK);
    const [project] = task
      ? await tx.select().from(projects).where(eq(projects.id, task.projectId))
      : [];
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(and(eq(taskChannels.id, subject.channelId), eq(taskChannels.taskId, subject.taskId)))
      .for("update");
    if (!task || !project || !channel) throw new OutboxError("channel_not_found");
    if (input.actor.kind === "agent" && input.op === "post") checkReplyAdmission(tx, channel);
    if (remoteCoordinates(channel.coordinates)) {
      if (input.op === "result_card") {
        if (
          input.actor.kind !== "system" ||
          !("op" in input.payload) ||
          input.payload.op !== "result_card" ||
          (input.payload.phase === "review"
            ? lifecycle || !input.disclosure || channel.kind !== "pr_comment"
            : !lifecycle || input.laneRole !== "terminal" || input.disclosure)
        )
          throw new OutboxError("unsupported_op");
      } else if (
        input.op !== "post" ||
        input.actor.kind !== "agent" ||
        input.payload.notice ||
        input.payload.automaticResult ||
        lifecycle
      )
        throw new OutboxError("unsupported_op");
    }
    if (input.disclosure)
      await authorizeDisclosureEnqueue(tx, input.disclosure, task.id, channel.id, {
        op: input.op,
        payload: input.payload,
      });
    const replay = await existing(tx, project.accountId, input.idempotencyKey);
    if (replay) {
      const adaptedRoot = replay.op === "create_root" && canCarryInputInRoot(input, lifecycle);
      if (
        replay.taskId !== task.id ||
        replay.channelId !== channel.id ||
        replay.disclosureGrantId !== (input.disclosure?.grantId ?? null) ||
        replay.disclosureGeneration !== (input.disclosure?.generation ?? null) ||
        (replay.op !== input.op && !adaptedRoot)
      )
        throw new OutboxError("invalid_payload");
      return replay;
    }
    if (
      channel.status === "closed" &&
      !(input.op === "closure_notice" && input.laneRole === "terminal")
    )
      throw new OutboxError("channel_closed");
    const kind = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind];
    const outbound = kind?.outbound;
    if (!outbound || (!outbound.supportedOps.includes(input.op) && input.op !== "closure_notice"))
      throw new OutboxError("unsupported_op");
    if (input.op === "post" && !outbound.postable && !input.payload.notice)
      throw new OutboxError("channel_not_postable");
    const connectionKey = kind.connectionKey(channel.coordinates);
    if (!connectionKey) throw new OutboxError("destination_unauthorized");
    const destination: OutboxDestinationSnapshot = {
      provider: channel.provider,
      kind: channel.kind,
      connection: { accountId: project.accountId, provider: channel.provider, connectionKey },
      coordinates: channel.coordinates,
      logicalKey: channel.logicalKey,
    };
    if ("op" in input.payload && input.payload.op === "status") {
      const snapshot = await completeChannelStatusSnapshot(tx, channel, input.payload);
      input = { ...input, payload: { ...input.payload, snapshot } };
      await tx
        .update(taskChannels)
        .set({ statusSnapshot: snapshot })
        .where(eq(taskChannels.id, channel.id));
    }
    if (
      input.actor.kind === "agent" &&
      "op" in input.payload &&
      (input.payload.op === "post" || input.payload.op === "create_root")
    ) {
      // Freeze answer coverage at admission, never at a later provider outcome.
      input = {
        ...input,
        payload: {
          ...input.payload,
          composerRevision: channel.statusSnapshot?.composer?.revision ?? null,
          addressedMessageIds: (channel.statusSnapshot?.targets ?? [])
            .filter((target) => !target.answered)
            .map((target) => target.messageId),
        },
      };
    }
    const base = {
      accountId: project.accountId,
      projectId: project.id,
      taskId: task.id,
      taskCycle:
        (
          await tx
            .select({ cycle: taskStates.cycle })
            .from(taskStates)
            .where(eq(taskStates.taskId, task.id))
        )[0]?.cycle ?? null,
      channelId: channel.id,
      destination,
      accessRevision: channel.accessRevision,
      bindingRevision: channel.bindingRevision,
      actor: input.actor,
      disclosureGrantId: input.disclosure?.grantId ?? null,
      disclosureGeneration: input.disclosure?.generation ?? null,
      dueAt: dbNow(),
    };
    let dependency = input.dependsOnOpId;
    let rootGeneration = input.rootGeneration;
    if (outbound.rootRequired(channel.coordinates) && input.op !== "create_root") {
      const rootKey = `root:${channel.id}:${channel.rootGeneration}`;
      // A first text operation owns its caller key; generation identity locates that same root.
      let [root] = await tx
        .select(outboxProjection())
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, project.accountId),
            eq(integrationOutbox.channelId, channel.id),
            eq(integrationOutbox.rootGeneration, channel.rootGeneration),
            eq(integrationOutbox.op, "create_root"),
          ),
        );
      if (!root) {
        if (!outbound.supportedOps.includes("create_root")) throw new OutboxError("unsupported_op");
        const id = randomUUID();
        const carriesInput = canCarryInputInRoot(input, lifecycle);
        const [created] = await insertOutbox(tx)
          .values({
            ...base,
            id,
            op: "create_root",
            payload: {
              op: "create_root",
              ...(input.payload.automaticResult ? { automaticResult: true as const } : {}),
              ...(carriesInput && input.payload.notice ? { notice: input.payload.notice } : {}),
              ...(carriesInput && "addressedMessageIds" in input.payload
                ? { addressedMessageIds: input.payload.addressedMessageIds }
                : {}),
              ...(carriesInput && "composerRevision" in input.payload
                ? { composerRevision: input.payload.composerRevision }
                : {}),
              text: "text" in input.payload ? (input.payload.text ?? "Task") : "Task",
              ...("offerId" in input.payload && input.payload.offerId
                ? { offerId: input.payload.offerId }
                : {}),
              ...("breakoutIntentId" in input.payload && input.payload.breakoutIntentId
                ? { breakoutIntentId: input.payload.breakoutIntentId }
                : {}),
            },
            idempotencyKey: carriesInput ? input.idempotencyKey : rootKey,
            dependsOnOpId: carriesInput ? input.dependsOnOpId : undefined,
            marker: `unc-root:${id}`,
            rootGeneration: channel.rootGeneration,
          })
          .returning(outboxProjection());
        if (created && carriesInput) {
          wakeDueWorkJobs(["integration-outbox-dispatch"]);
          return created;
        }
        root = created;
      }
      if (!root) throw new OutboxError("outbox_failed");
      root = await admitExternalOutboxEnqueue(tx, root);
      rootGeneration = root.rootGeneration ?? undefined;
      if (root.status !== "sent") dependency = root.id;
    }
    let seq = input.lifecycleSeq;
    if (lifecycle) {
      const [current] = await tx
        .select({ seq: taskChannels.lifecycleSeq })
        .from(taskChannels)
        .where(eq(taskChannels.id, channel.id));
      seq = (current?.seq ?? channel.lifecycleSeq) + 1;
      await tx
        .update(taskChannels)
        .set({ lifecycleSeq: seq })
        .where(eq(taskChannels.id, channel.id));
    }
    const [row] = await insertOutbox(tx)
      .values({
        ...base,
        op: input.op,
        payload: input.payload,
        idempotencyKey: input.idempotencyKey,
        dependsOnOpId: dependency,
        lifecycleSeq: seq,
        laneRole: lifecycle ? (input.laneRole ?? "transition") : input.laneRole,
        rootGeneration,
        marker: input.op === "create_root" ? `unc-root:${randomUUID()}` : null,
      })
      .returning(outboxProjection());
    if (!row) throw new OutboxError("outbox_failed");
    if (remoteCoordinates(channel.coordinates) && !forgeReplyOperation(row))
      throw new OutboxError("unsupported_op");
    wakeDueWorkJobs(["integration-outbox-dispatch"]);
    return row;
  }
  if ("kind" in input.subject && input.subject.kind === "task_user") {
    const subject = input.subject;
    if (
      input.op !== "open_private_channel" ||
      !("op" in input.payload) ||
      input.payload.op !== input.op ||
      input.disclosure ||
      input.dependsOnOpId ||
      input.laneRole ||
      input.lifecycleSeq !== undefined ||
      input.rootGeneration !== undefined ||
      !subject.principalUserId ||
      !subject.recipientProviderUserId
    )
      throw new OutboxError("invalid_payload");
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, subject.taskId));
    const [project] = task
      ? await tx.select().from(projects).where(eq(projects.id, task.projectId))
      : [];
    if (!task || !project || project.accountId !== subject.connection.accountId)
      throw new OutboxError("destination_unauthorized");
    const spec = getIntegrationProvider(subject.connection.provider).taskUser;
    if (!spec?.supportedOps.includes(input.op)) throw new OutboxError("unsupported_op");
    const matches = (row: OutboxRow) =>
      row.subjectKind === "task_user" &&
      row.taskId === task.id &&
      row.projectId === task.projectId &&
      row.principalUserId === subject.principalUserId &&
      row.recipientProviderUserId === subject.recipientProviderUserId &&
      row.destination.connection.connectionKey === subject.connection.connectionKey &&
      row.destination.provider === subject.connection.provider &&
      JSON.stringify(row.payload) === JSON.stringify(input.payload);
    const replay = await existing(tx, project.accountId, input.idempotencyKey);
    if (replay) {
      if (!matches(replay)) throw new OutboxError("invalid_payload");
      return replay;
    }
    const now = new Date();
    const op: OutboxRow = {
      quotaCapKey: null,
      taskCycle: null,
      providerDispatchStartedAt: null,
      providerDispatchLeaseUntil: null,
      id: randomUUID(),
      accountId: subject.connection.accountId,
      projectId: task.projectId,
      subjectKind: "task_user",
      identityHoldId: null,
      userNoticeId: null,
      disclosureGrantId: null,
      disclosureGeneration: null,
      recipientProviderUserId: subject.recipientProviderUserId,
      originChannel: null,
      principalUserId: subject.principalUserId,
      destination: {
        provider: subject.connection.provider,
        kind: "task_user",
        connection: subject.connection,
        coordinates: {},
        logicalKey: input.payload.intentId,
      },
      op: input.op,
      payload: input.payload,
      actor: input.actor,
      idempotencyKey: input.idempotencyKey,
      taskId: task.id,
      deliveryId: null,
      channelId: null,
      accessRevision: null,
      bindingRevision: null,
      providerCheckpoint: null,
      marker: null,
      rootClaimId: null,
      status: "pending",
      lifecycleSeq: null,
      laneRole: null,
      rootGeneration: null,
      resolution: null,
      resolvedAt: null,
      resendCount: 0,
      dueAt: now,
      claimToken: null,
      claimExpiresAt: null,
      retryFirstFailedAt: null,
      reconcileFirstFailedAt: null,
      attempts: 0,
      retryAfter: null,
      lastErrorCode: null,
      reconcileDueAt: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      reconcileAttempts: 0,
      reconcileRetryAfter: null,
      reconcileLastErrorCode: null,
      dependsOnOpId: null,
      providerMessageId: null,
      receipt: null,
      sentAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const destination = {
      subject: "task_user" as const,
      accountId: op.accountId,
      projectId: task.projectId,
      taskId: task.id,
      connection: subject.connection,
      principalUserId: subject.principalUserId,
      recipientProviderUserId: subject.recipientProviderUserId,
      outboxRow: op,
    };
    const proof = await getAuthorityKind(spec.sendAuthorityKind).acquireSendAuthority?.(
      tx,
      destination,
    );
    if (!proof || "refused" in proof) throw new OutboxError("destination_unauthorized");
    assertSendAuthorityProof(tx, destination, proof);
    await tx.select().from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
    const check = await spec.recheckDestination(tx, destination, proof);
    if ("refused" in check) throw new OutboxError("destination_unauthorized");
    const [saved] = await insertOutbox(tx)
      .values({
        ...op,
        taskCycle:
          (
            await tx
              .select({ cycle: taskStates.cycle })
              .from(taskStates)
              .where(eq(taskStates.taskId, task.id))
          )[0]?.cycle ?? null,
        dueAt: dbNow(),
        createdAt: dbNow(),
        updatedAt: dbNow(),
      })
      .onConflictDoNothing()
      .returning(outboxProjection());
    const row = saved ?? (await existing(tx, op.accountId, op.idempotencyKey));
    if (!row || !matches(row)) throw new OutboxError("invalid_payload");
    if (saved) wakeDueWorkJobs(["integration-outbox-dispatch"]);
    return row;
  }
  if ("kind" in input.subject) {
    const subject = input.subject;
    if (!["identity_prompt", "user_notice"].includes(input.op))
      throw new OutboxError("unsupported_op");
    if (!("op" in input.payload)) throw new OutboxError("invalid_payload");
    const holdId =
      "identity_hold" in subject.authorization ? subject.authorization.identity_hold : null;
    const noticeId = "notice" in subject.authorization ? subject.authorization.notice : null;
    if (
      !subject.recipientProviderUserId ||
      input.disclosure ||
      input.dependsOnOpId ||
      input.laneRole ||
      input.lifecycleSeq !== undefined ||
      input.rootGeneration !== undefined ||
      !(
        (input.payload.op === "identity_prompt" &&
          input.op === "identity_prompt" &&
          input.payload.holdId === holdId &&
          !noticeId) ||
        (input.payload.op === "user_notice" &&
          input.op === "user_notice" &&
          input.payload.noticeId === noticeId &&
          !holdId &&
          !subject.originChannel)
      )
    )
      throw new OutboxError("invalid_payload");
    const spec = getIntegrationProvider(subject.connection.provider).connectionUser;
    if (!spec?.supportedOps.includes(input.op)) throw new OutboxError("unsupported_op");
    const matches = (row: OutboxRow) =>
      (row.subjectKind === "connection_user" || row.subjectKind === "connection_identity") &&
      row.identityHoldId === holdId &&
      row.userNoticeId === noticeId &&
      row.recipientProviderUserId === subject.recipientProviderUserId &&
      row.originChannel === (subject.originChannel ?? null) &&
      row.destination.connection.connectionKey === subject.connection.connectionKey &&
      row.destination.provider === subject.connection.provider &&
      row.op === input.op;
    const replay = await existing(tx, subject.connection.accountId, input.idempotencyKey);
    if (replay) {
      if (!matches(replay)) throw new OutboxError("invalid_payload");
      return replay;
    }
    const now = new Date();
    const op: OutboxRow = {
      quotaCapKey: null,
      taskCycle: null,
      providerDispatchStartedAt: null,
      providerDispatchLeaseUntil: null,
      id: randomUUID(),
      accountId: subject.connection.accountId,
      projectId: null,
      subjectKind: "connection_user",
      identityHoldId: holdId,
      userNoticeId: noticeId,
      disclosureGrantId: null,
      disclosureGeneration: null,
      recipientProviderUserId: subject.recipientProviderUserId,
      originChannel: subject.originChannel ?? null,
      principalUserId: null,
      destination: {
        provider: subject.connection.provider,
        kind: "connection_user",
        connection: subject.connection,
        coordinates: {},
        logicalKey: JSON.stringify(subject.authorization),
      },
      op: input.op,
      payload: input.payload,
      actor: input.actor,
      idempotencyKey: input.idempotencyKey,
      taskId: null,
      deliveryId: null,
      channelId: null,
      accessRevision: null,
      bindingRevision: null,
      providerCheckpoint: null,
      marker: null,
      rootClaimId: null,
      status: "pending",
      lifecycleSeq: null,
      laneRole: null,
      rootGeneration: null,
      resolution: null,
      resolvedAt: null,
      resendCount: 0,
      dueAt: now,
      claimToken: null,
      claimExpiresAt: null,
      retryFirstFailedAt: null,
      reconcileFirstFailedAt: null,
      attempts: 0,
      retryAfter: null,
      lastErrorCode: null,
      reconcileDueAt: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      reconcileAttempts: 0,
      reconcileRetryAfter: null,
      reconcileLastErrorCode: null,
      dependsOnOpId: null,
      providerMessageId: null,
      receipt: null,
      sentAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const destination = {
      purpose: "enqueue" as const,
      subject: "connection_user" as const,
      accountId: op.accountId,
      projectId: null,
      connection: subject.connection,
      authorization: subject.authorization,
      recipientProviderUserId: subject.recipientProviderUserId,
      originChannel: subject.originChannel ?? null,
      outboxRow: op,
    };
    const proof = await getAuthorityKind(spec.sendAuthorityKind).acquireSendAuthority?.(
      tx,
      destination,
    );
    if (!proof || "refused" in proof) throw new OutboxError("destination_unauthorized");
    // A projectless prompt gets its exact coordinates from the locked authority.
    op.destination.coordinates = readSendAuthorityProof(
      tx,
      proof,
    ).outboxRow.destination.coordinates;
    assertSendAuthorityProof(tx, destination, proof);
    const [saved] = await insertOutbox(tx)
      .values({ ...op, dueAt: dbNow(), createdAt: dbNow(), updatedAt: dbNow() })
      .onConflictDoNothing()
      .returning(outboxProjection());
    const row = saved ?? (await existing(tx, op.accountId, op.idempotencyKey));
    if (!row || !matches(row)) throw new OutboxError("invalid_payload");
    if (saved) wakeDueWorkJobs(["integration-outbox-dispatch"]);
    return row;
  }
  if (
    "kind" in input.subject ||
    input.op === "identity_prompt" ||
    input.op === "user_notice" ||
    input.op === "open_private_channel" ||
    input.disclosure
  )
    throw new OutboxError("unsupported_op");
  const subject = input.subject;
  assertJsonbSafe({ ...subject.destination, connection: { ...subject.destination.connection } });
  const [delivery] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, subject.deliveryId));
  const projectId = delivery?.destinationProjectId ?? subject.projectId;
  if (
    !delivery ||
    !projectId ||
    (delivery.destinationProjectId &&
      subject.projectId &&
      subject.projectId !== delivery.destinationProjectId)
  )
    throw new OutboxError("destination_unauthorized");
  const [project] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, delivery.accountId)));
  if (
    !project ||
    subject.destination.connection.accountId !== delivery.accountId ||
    subject.destination.connection.provider !== subject.destination.provider
  )
    throw new OutboxError("destination_unauthorized");
  const replay = await existing(tx, project.accountId, input.idempotencyKey);
  if (replay) {
    if (
      replay.deliveryId !== delivery.id ||
      replay.projectId !== projectId ||
      replay.op !== input.op
    )
      throw new OutboxError("invalid_payload");
    return replay;
  }
  const kind = getIntegrationProvider(subject.destination.provider).channelKinds?.[
    subject.destination.kind
  ];
  if (!kind?.outbound?.supportedOps.includes(input.op) || input.op === "create_root")
    throw new OutboxError("unsupported_op");
  if (
    kind.coordinateSchema &&
    !kind.coordinateSchema.safeParse(subject.destination.coordinates).success
  )
    throw new OutboxError("invalid_payload");
  if (
    kind.connectionKey(subject.destination.coordinates) !==
    subject.destination.connection.connectionKey
  )
    throw new OutboxError("destination_unauthorized");
  const [inbox] = await tx
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, delivery.inboxId));
  if (!inbox) throw new OutboxError("destination_unauthorized");
  const prepared = prepareTaskChannelDestinations([
    {
      accountId: project.accountId,
      projectId,
      channel: {
        provider: subject.destination.provider,
        kind: subject.destination.kind,
        destination: subject.destination.coordinates,
        result: false,
        triggerOrigin: false,
      },
      actor: inbox.actor,
      inbox,
      stage: "followup",
    },
  ]);
  await lockRoutingAuthorityFences(tx, prepared.fences);
  let destination = subject.destination;
  let revisions: { accessRevision: number | null; bindingRevision: number | null };
  try {
    const [proof] = resolveTaskChannelDestinations(tx, prepared);
    if (!proof) throw new OutboxError("destination_unauthorized");
    const resolved = readTaskChannelDestination(tx, projectId, proof).destination;
    revisions = resolved;
    if (remoteRoutingEvidence(inbox)) {
      if (!resolved.coordinates) throw new OutboxError("destination_unauthorized");
      const connectionKey = kind.connectionKey(resolved.coordinates);
      if (!connectionKey) throw new OutboxError("destination_unauthorized");
      destination = {
        ...destination,
        connection: { ...destination.connection, connectionKey },
        coordinates: resolved.coordinates,
      };
    }
  } catch (error) {
    if (error instanceof RoutingRefusal) throw new OutboxError("destination_unauthorized");
    throw error;
  }
  const [row] = await insertOutbox(tx)
    .values({
      accountId: project.accountId,
      projectId,
      deliveryId: delivery.id,
      subjectKind: "pre_task",
      destination,
      accessRevision: revisions.accessRevision,
      bindingRevision: revisions.bindingRevision,
      op: input.op,
      payload: input.payload,
      actor: input.actor,
      idempotencyKey: input.idempotencyKey,
      dependsOnOpId: input.dependsOnOpId,
      dueAt: dbNow(),
    })
    .onConflictDoNothing()
    .returning(outboxProjection());
  const saved = row ?? (await existing(tx, project.accountId, input.idempotencyKey));
  if (!saved) throw new OutboxError("outbox_failed");
  if (saved.deliveryId !== delivery.id || saved.projectId !== projectId || saved.op !== input.op)
    throw new OutboxError("invalid_payload");
  if (row) wakeDueWorkJobs(["integration-outbox-dispatch"]);
  return saved;
}
/** Caller owns the state transaction; outbound I/O never happens here. */
export function enqueueOutboxOp(tx: Tx, input: EnqueueOutboxInput): Promise<OutboxRow> {
  return outboxCallerBoundary(async () =>
    admitExternalOutboxEnqueue(tx, await enqueue(tx, input, false)),
  );
}
/** Allocates exactly one sequence per idempotency key while holding the channel row. */
export function enqueueLifecycleOutboxOp(
  tx: Tx,
  input: Omit<EnqueueOutboxInput, "subject" | "op" | "laneRole" | "lifecycleSeq"> & {
    subject: { taskId: string; channelId: string };
    op: "status" | "result_card" | "closure_notice";
    laneRole?: "transition" | "terminal";
  },
): Promise<OutboxRow> {
  return outboxCallerBoundary(async () =>
    admitExternalOutboxEnqueue(tx, await enqueue(tx, input, true)),
  );
}
