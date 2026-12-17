import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import type { EnqueueObservation } from "./external-predicates";
export { outboxEnqueueObservationSql } from "./external-predicates";
import {
  externalOutboxRetryError,
  externalOutboxRetryOperation,
  outboxOperationFirstFailedAt,
} from "./external-retry";
/* eslint-disable @typescript-eslint/no-restricted-types -- the client proxy forwards heterogeneous typed provider method signatures without inspecting provider data. */
import { registerExternalWorkKind } from "@/server/external-failure/registry";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  integrationOutbox,
  externalFailureCauses,
  externalFailureBlockedWork,
  tasks,
  taskStates,
  taskChannels,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type {
  OutboxRow,
  ChannelOutboundSpec,
  OutboxOpHandler,
  ReconcileHandler,
} from "../routing/registry";
import { forgeCoordinatesSchema, forgePromptCoordinatesSchema } from "../forge/contracts";
import {
  externalCauseGate,
  withExternalCause,
  clearExternalFailureCause,
  clearExternalFailureCauses,
  lockExternalCauseForUnblock,
  linkBlockedWork,
  lockOwnersSkipLocked,
  markUnblockPending,
  createExternalAttemptCache,
  acquireExternalAdmission,
  type ExternalAttemptCache,
  type ExternalGateOptions,
  type ExternalAdmission,
  type ExternalCauseKey,
  type BlockedExternalWork,
} from "@/server/external-failure";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { recordBootstrapResultFailures } from "./delivery-failure-record";

export function outboxExternalKey(row: OutboxRow, operation: string): ExternalCauseKey | null {
  const provider = row.destination.provider;
  const connection = row.destination.connection.connectionKey;
  const base = { accountId: row.accountId };
  if (provider === "slack")
    return {
      ...base,
      system: "slack",
      scopeKey: `integration:${connection}`,
      credentialKey: `slack:${connection}`,
      workKind: `slack_outbox:${operation}`,
    };
  if (provider === "outgoing_webhook")
    return {
      ...base,
      system: provider,
      scopeKey: `integration:${connection.replace(/^destination:/, "")}`,
      credentialKey: "none",
      workKind: `outgoing_webhook:${operation}`,
    };
  if (provider !== "github" && provider !== "gitlab") return null;
  const prompt = forgePromptCoordinatesSchema.safeParse(row.destination.coordinates).data;
  if (prompt && row.op === "identity_prompt")
    return {
      ...base,
      system: provider,
      scopeKey: `repo:${provider}:${prompt.host}:${prompt.repoId}`,
      credentialKey: prompt.prompt.credentialKey,
      workKind: `forge_outbox:${operation}`,
    };
  const parsed = forgeCoordinatesSchema.safeParse(row.destination.coordinates);
  if (!parsed.success) return null;
  const c = parsed.data;
  const credentialKey =
    c.authority.config.via === "pat"
      ? c.authority.secretId
        ? `pat:${c.authority.secretId}`
        : null
      : `${provider === "github" ? "app" : "gitlab_bot"}:${c.authority.config.integrationId}`;
  return credentialKey
    ? {
        ...base,
        system: provider,
        scopeKey: `repo:${provider}:${c.host}:${c.repoId}`,
        credentialKey,
        workKind: `forge_outbox:${operation}`,
      }
    : null;
}
function outboxExternalOperations(row: OutboxRow, intent: "send" | "reconcile"): string[] {
  if (row.destination.provider === "outgoing_webhook") return ["POST"];
  if (row.destination.provider !== "slack") {
    if (intent === "reconcile")
      return row.op === "identity_prompt" && row.destination.coordinates.prompt
        ? ["getCommentTarget", "findCommentByMarker"]
        : ["findCommentByMarker"];
    return [
      "getCommentTarget",
      "getPostingIdentity",
      row.op === "update"
        ? "updateComment"
        : row.op === "delete"
          ? "deleteComment"
          : row.op === "reaction"
            ? "remove" in row.payload && row.payload.remove
              ? "removeReaction"
              : "addReaction"
            : "postComment",
    ];
  }
  if (intent === "send" && row.op === "upload")
    return ["files.getUploadURLExternal", "files.upload", "files.completeUploadExternal"];
  if (intent === "send" && row.op === "status")
    return ["chat.update", "assistant.threads.setStatus"];
  if (intent === "send" && (row.op === "identity_prompt" || row.op === "user_notice"))
    return ["conversations.info", "conversations.open", "chat.postEphemeral", "chat.postMessage"];
  if (intent === "reconcile")
    return [
      "auth.test",
      row.op === "upload" ? "files.info" : "conversations.replies",
      "conversations.history",
    ];
  return [
    row.op === "update" || row.op === "status"
      ? "chat.update"
      : row.op === "delete"
        ? "chat.delete"
        : row.op === "reaction"
          ? "remove" in row.payload && row.payload.remove
            ? "reactions.remove"
            : "reactions.add"
          : row.op === "upload"
            ? "files.upload"
            : row.op === "unfurl"
              ? "chat.unfurl"
              : row.op === "open_private_channel"
                ? "conversations.open"
                : "chat.postMessage",
  ];
}
const attemptSlot = Symbol.for("unc.outbox.external-attempt");
interface OutboxExternalAttempt {
  cache: ExternalAttemptCache;
  intent: "send" | "reconcile";
  now: Date;
}
type AttemptRow = OutboxRow & { [attemptSlot]?: OutboxExternalAttempt };
export function startExternalOutboxAttempt(
  row: OutboxRow,
  intent: "send" | "reconcile",
  now = new Date(),
): OutboxRow {
  (row as AttemptRow)[attemptSlot] = { cache: createExternalAttemptCache(), intent, now };
  return row;
}
export function carryExternalOutboxAttempt(from: OutboxRow, to: OutboxRow): OutboxRow {
  (to as AttemptRow)[attemptSlot] = (from as AttemptRow)[attemptSlot];
  return to;
}
export function externalOutboxAttemptNow(row: OutboxRow): Date {
  return attemptFor(row).now;
}
function attemptFor(row: OutboxRow): OutboxExternalAttempt {
  if (!(row as AttemptRow)[attemptSlot])
    startExternalOutboxAttempt(row, row.status === "unconfirmed" ? "reconcile" : "send");
  const attempt = (row as AttemptRow)[attemptSlot];
  if (!attempt) throw new Error("Outbox attempt context missing");
  return attempt;
}
export async function outboxOperationAdmission(
  db: AppDbOrTx,
  row: OutboxRow,
  operation: string,
  options: Pick<ExternalGateOptions, "expectedGeneration"> & {
    credentialFingerprint?: string;
  } = {},
): Promise<ExternalAdmission | null> {
  const key = outboxExternalKey(row, operation);
  if (!key) return null;
  const attempt = attemptFor(row);
  const owner = {
    workKind: "integration_outbox",
    workId: row.id,
    taskId: row.taskId,
    projectId: row.projectId,
  };
  const token = attempt.intent === "send" ? row.claimToken : row.reconcileClaimToken;
  return acquireExternalAdmission(
    attempt.cache,
    {
      key,
      owner,
      intent: attempt.intent,
      leaseToken: token ?? "unclaimed",
      generation: `${row.resendCount}:${row.rootGeneration ?? "none"}`,
      credentialFingerprint: options.credentialFingerprint ?? JSON.stringify(row.destination),
    },
    () =>
      externalCauseGate(db, key, {
        now: attempt.now,
        firstFailedAt: outboxOperationFirstFailedAt(row, key.workKind, attempt.intent),
        projectId: row.projectId,
        integrationId:
          key.system === "slack" ? row.destination.connection.connectionKey : undefined,
        owner,
        expectedGeneration: options.expectedGeneration,
        ownerPredicate: token
          ? sql<boolean>`EXISTS (SELECT 1 FROM ${integrationOutbox}
      WHERE ${integrationOutbox.id} = ${row.id}
      AND ${integrationOutbox.resendCount} = ${row.resendCount}
      AND ${
        attempt.intent === "send"
          ? sql`${integrationOutbox.claimToken} = ${token} AND ${integrationOutbox.status} IN ('pending','sending') AND ${integrationOutbox.claimExpiresAt} > ${attempt.now}`
          : sql`${integrationOutbox.reconcileClaimToken} = ${token} AND ${integrationOutbox.status} = 'unconfirmed' AND ${integrationOutbox.reconcileClaimExpiresAt} > ${attempt.now}`
      })`
          : undefined,
      }),
  );
}
/** Owner authority and the outbox row must be locked before resetting its shared episodes. */
export async function retryExternalOutboxFailures(tx: AppDbOrTx, row: OutboxRow): Promise<void> {
  const linked = await tx
    .select({ cause: externalFailureCauses })
    .from(externalFailureCauses)
    .innerJoin(
      externalFailureBlockedWork,
      eq(externalFailureBlockedWork.causeId, externalFailureCauses.id),
    )
    .where(
      and(
        eq(externalFailureBlockedWork.workKind, "integration_outbox"),
        eq(externalFailureBlockedWork.workId, row.id),
        eq(externalFailureCauses.accountId, row.accountId),
      ),
    )
    .orderBy(externalFailureCauses.credentialKey, externalFailureCauses.id);
  for (const { cause: snapshot } of linked) {
    const cause = await lockExternalCauseForUnblock(tx, snapshot);
    if (cause)
      await clearExternalFailureCauses(
        tx,
        { accountId: row.accountId, causeId: cause.id },
        "outbox_row_retry",
      );
  }
}
export const admitExternalOutbox = async (
  db: AppDbOrTx,
  row: OutboxRow,
  context: Parameters<NonNullable<ChannelOutboundSpec["externalAdmission"]>>[2],
): Promise<ExternalAdmission | null> => {
  const attempt = attemptFor(row);
  attempt.now = context.now;
  attempt.intent = context.intent;
  // POST is the processor's actual operation; other providers admit each reached client method.
  if (row.destination.provider === "outgoing_webhook")
    return outboxOperationAdmission(db, row, "POST");
  const operation = context.intent === "send" ? row.lastErrorCode : row.reconcileLastErrorCode;
  const workKind = externalOutboxRetryOperation(operation);
  if (!workKind || !context.firstFailedAt) return null;
  return outboxOperationAdmission(db, row, workKind.slice(workKind.indexOf(":") + 1));
};
/** Persist the shared clock/block before a fresh idempotency key can create runtime demand. */
export async function admitExternalOutboxEnqueue<
  T extends OutboxRow & { externalObservation?: EnqueueObservation },
>(tx: AppDbOrTx, row: T, now?: Date): Promise<T> {
  if (row.status !== "pending") return row;
  const observation = row.externalObservation;
  if (!observation) throw new Error("Outbox enqueue observation required");
  let firstFailedAt = row.retryFirstFailedAt;
  let retryOperation = row.lastErrorCode;
  let blocked = false;
  for (const operation of outboxExternalOperations(row, "send")) {
    const key = outboxExternalKey(row, operation);
    if (!key) continue;
    const observed = observation.causes.find((cause) => cause.workKind === key.workKind);
    const seed = outboxOperationFirstFailedAt(row, key.workKind, "send");
    if (
      !observation.pending &&
      !observed?.blocked &&
      !observed?.firstFailedAt &&
      (!seed || (observed?.resetAt && seed <= new Date(observed.resetAt)))
    )
      continue;
    const gate = await externalCauseGate(tx, key, {
      now,
      firstFailedAt: seed,
      projectId: row.projectId,
      owner: {
        workKind: "integration_outbox",
        workId: row.id,
        taskId: row.taskId,
        projectId: row.projectId,
      },
    });
    if (gate.firstFailedAt && (!firstFailedAt || gate.firstFailedAt < firstFailedAt)) {
      firstFailedAt = gate.firstFailedAt;
      retryOperation = externalOutboxRetryError(gate.key.workKind, gate.firstFailedAt);
    }
    if (gate.blocked) {
      blocked = true;
      break;
    }
  }
  if (!blocked && firstFailedAt?.getTime() === row.retryFirstFailedAt?.getTime()) return row;
  const [saved] = await tx
    .update(integrationOutbox)
    .set({
      retryFirstFailedAt: firstFailedAt,
      lastErrorCode: retryOperation,
      ...(blocked
        ? {
            status: "failed" as const,
            dueAt: null,
            retryAfter: null,
            lastErrorCode: "external_cause_blocked",
          }
        : {}),
    })
    .where(eq(integrationOutbox.id, row.id))
    .returning();
  if (blocked) await recordBootstrapResultFailures(tx, row);
  return saved ? { ...row, ...saved } : row;
}
/** Socket-free settlement of blocked candidates observed by the existing bounded claim SELECT. */
export async function settleExternalOutboxClaim(
  tx: AppDbOrTx,
  row: OutboxRow & { externalObservation: EnqueueObservation },
  now: Date,
): Promise<void> {
  if (row.status === "pending") {
    const saved = await admitExternalOutboxEnqueue(tx, row, now);
    if (
      saved.status === "pending" &&
      saved.retryFirstFailedAt &&
      saved.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS <= now.getTime()
    )
      await tx
        .update(integrationOutbox)
        .set({
          status: "failed",
          dueAt: null,
          retryAfter: null,
          lastErrorCode: "retry_exhausted",
          updatedAt: now,
        })
        .where(eq(integrationOutbox.id, row.id));
    return;
  }
  let parked = row.externalObservation.pending;
  for (const operation of outboxExternalOperations(row, "reconcile")) {
    const key = outboxExternalKey(row, operation);
    if (!key) continue;
    const observation = row.externalObservation.causes.find(
      (cause) => cause.workKind === key.workKind,
    );
    if (!observation?.blocked && !observation?.firstFailedAt && !row.externalObservation.pending)
      continue;
    const gate = await externalCauseGate(tx, key, {
      now,
      firstFailedAt: outboxOperationFirstFailedAt(row, key.workKind, "reconcile"),
      projectId: row.projectId,
      owner: {
        workKind: "integration_outbox",
        workId: row.id,
        taskId: row.taskId,
        projectId: row.projectId,
      },
    });
    parked ||= gate.blocked || gate.pendingUnblock;
  }
  const exhausted =
    row.reconcileFirstFailedAt &&
    row.reconcileFirstFailedAt.getTime() + RETRY_GIVE_UP_MS <= now.getTime();
  if (parked || exhausted)
    await tx
      .update(integrationOutbox)
      .set({
        reconcileDueAt: null,
        reconcileRetryAfter: null,
        reconcileLastErrorCode: parked ? "external_cause_blocked" : "retry_exhausted",
      })
      .where(eq(integrationOutbox.id, row.id));
}
const successfulOperations = new WeakMap<OutboxRow, ExternalAdmission>();
export function confirmExternalOutboxDispatch(handler: OutboxOpHandler): OutboxOpHandler {
  return {
    async dispatch(op, destination, ctx) {
      successfulOperations.delete(op);
      const result = await handler.dispatch(op, destination, ctx);
      return "sent" in result
        ? { ...result, externalSuccess: successfulOperations.get(op) }
        : result;
    },
  };
}
export function confirmExternalOutboxReconcile(handler: ReconcileHandler): ReconcileHandler {
  return {
    ...handler,
    async reconcile(op, destination, ctx) {
      successfulOperations.delete(op);
      const result = await handler.reconcile(op, destination, ctx);
      return "found" in result
        ? { ...result, externalSuccess: successfulOperations.get(op) }
        : result;
    },
  };
}
/** Identity preparation can perform I/O but is not proof of success for the requested operation. */
export async function prepareExternalOutboxClient<T>(
  db: AppDbOrTx,
  row: OutboxRow,
  operation: string,
  prepare: () => Promise<T> | T,
): Promise<T> {
  const gate = await outboxOperationAdmission(db, row, operation);
  return gate ? await withExternalCause(gate, async () => await prepare()) : await prepare();
}
/** Client methods return validated provider responses; only that exact operation clears its episode. */
async function callExternalOutbox<T>(
  db: AppDbOrTx,
  row: OutboxRow,
  operation: string,
  run: () => Promise<T>,
  options: Pick<ExternalGateOptions, "expectedGeneration"> & { credentialFingerprint?: string },
): Promise<T> {
  const gate = await outboxOperationAdmission(db, row, operation, options);
  if (!gate) return run();
  const result = await withExternalCause(gate, run);
  if (
    row.status === "unconfirmed" ||
    [
      "postComment",
      "updateComment",
      "deleteComment",
      "addReaction",
      "removeReaction",
      "chat.postMessage",
      "chat.update",
      "chat.delete",
      "reactions.add",
      "reactions.remove",
      "files.upload",
      "files.completeUploadExternal",
      "chat.unfurl",
    ].includes(operation)
  ) {
    successfulOperations.set(row, gate);
  } else await clearExternalFailureCause(db, gate, externalOutboxAttemptNow(row));
  return result;
}
export function externalOutboxClient<T extends object>(
  db: AppDbOrTx,
  row: OutboxRow,
  client: T,
  methods: Readonly<Record<string, string>>,
  options: Pick<ExternalGateOptions, "expectedGeneration"> & {
    credentialFingerprint?: string;
  } = {},
): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const operation = typeof property === "string" ? methods[property] : undefined;
      return (...args: unknown[]) => {
        const invoke = async (): Promise<unknown> => {
          const result: unknown = await Reflect.apply(value, target, args);
          return result;
        };
        return operation ? callExternalOutbox(db, row, operation, invoke, options) : invoke();
      };
    },
  });
}
export const forgeOutboxMethods = Object.fromEntries(
  [
    "getPostingIdentity",
    "getCommentTarget",
    "postComment",
    "updateComment",
    "deleteComment",
    "addReaction",
    "removeReaction",
    "findCommentByMarker",
    "readConversation",
  ].map((name) => [name, name]),
);
export const slackOutboxMethods = Object.fromEntries(
  [
    "chat.postMessage",
    "chat.update",
    "chat.delete",
    "conversations.open",
    "conversations.replies",
    "conversations.history",
    "auth.test",
    "conversations.info",
    "conversations.members",
    "chat.postEphemeral",
    "assistant.threads.setStatus",
    "chat.getPermalink",
    "reactions.add",
    "reactions.remove",
    "files.info",
    "files.upload",
    "files.getUploadURLExternal",
    "files.completeUploadExternal",
    "chat.unfurl",
  ].map((name) => [
    name === "files.upload"
      ? "uploadExternalFile"
      : name.replace(/\.([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    name,
  ]),
);

async function lockRows(tx: AppDbOrTx, rows: readonly OutboxRow[]) {
  let eligible = [...rows];
  for (const [table, column] of [
    [tasks, "taskId"],
    [taskChannels, "channelId"],
    [integrationInboxDeliveries, "deliveryId"],
    [integrationOutbox, "id"],
  ] as const) {
    const { locked } = await lockOwnersSkipLocked(
      tx,
      table,
      eligible.flatMap((row) => (row[column] ? [row[column]] : [])),
    );
    const ids = new Set(locked);
    eligible = eligible.filter((row) => !row[column] || ids.has(row[column]));
  }
  return eligible;
}
async function lockUnblockOwners(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
  const rows = links.length
    ? await tx
        .select()
        .from(integrationOutbox)
        .where(
          inArray(
            integrationOutbox.id,
            links.map((link) => link.workId),
          ),
        )
    : [];
  const ids = new Set((await lockRows(tx, rows)).map((row) => row.id));
  const existing = new Set(rows.map((row) => row.id));
  for (const link of links) if (!existing.has(link.workId)) ids.add(link.workId);
  return {
    locked: links.filter((link) => ids.has(link.workId)),
    skipped: links.filter((link) => !ids.has(link.workId)),
  };
}
for (const kind of ["forge_outbox", "slack_outbox", "outgoing_webhook"])
  registerExternalWorkKind(kind, {
    lockUnblockOwners,
    async settleOutstanding(tx, cause) {
      if (!cause.accountId) return;
      const operation = cause.workKind.slice(cause.workKind.indexOf(":") + 1);
      const rows = (
        await tx
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.accountId, cause.accountId),
              inArray(integrationOutbox.status, ["pending", "sending", "unconfirmed"]),
            ),
          )
      ).filter((row) => {
        const intent = row.status === "unconfirmed" ? "reconcile" : "send";
        const key = outboxExternalKey(row, operation);
        return (
          outboxExternalOperations(row, intent).includes(operation) &&
          key?.scopeKey === cause.scopeKey &&
          key.credentialKey === cause.credentialKey &&
          key.workKind === cause.workKind
        );
      });
      const locked = new Set((await lockRows(tx, rows)).map((row) => row.id));
      const now = await dueWorkTime(tx);
      for (const row of rows) {
        await linkBlockedWork(
          tx,
          cause.id,
          {
            workKind: "integration_outbox",
            workId: row.id,
            taskId: row.taskId,
            projectId: row.projectId,
          },
          now,
        );
        // Live sends retain their claim and ambiguous status until their original CAS settles.
        if (
          !locked.has(row.id) ||
          row.claimToken ||
          row.reconcileClaimToken ||
          row.status === "sending"
        )
          continue;
        await tx
          .update(integrationOutbox)
          .set(
            row.status === "unconfirmed"
              ? {
                  reconcileDueAt: null,
                  reconcileRetryAfter: null,
                  reconcileLastErrorCode: "external_cause_blocked",
                }
              : {
                  status: "failed",
                  dueAt: null,
                  retryAfter: null,
                  lastErrorCode: "external_cause_blocked",
                },
          )
          .where(eq(integrationOutbox.id, row.id));
        if (row.status !== "unconfirmed") await recordBootstrapResultFailures(tx, row);
      }
    },
    async unblock(tx, links) {
      const { locked, skipped } = await lockUnblockOwners(tx, links);
      await markUnblockPending(tx, skipped);
      const now = await dueWorkTime(tx);
      for (const link of locked) {
        const [row] = await tx
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, link.workId));
        if (!row || row.resolution || row.claimToken || row.reconcileClaimToken) {
          if (row?.claimToken || row?.reconcileClaimToken) await markUnblockPending(tx, [link]);
          continue;
        }
        if (row.taskId && row.taskCycle !== null) {
          const [state] = await tx
            .select({ cycle: taskStates.cycle })
            .from(taskStates)
            .where(eq(taskStates.taskId, row.taskId));
          if (!state || state.cycle !== row.taskCycle) continue;
        }
        if (row.channelId && row.rootGeneration !== null) {
          const [channel] = await tx
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, row.channelId));
          if (!channel || channel.rootGeneration !== row.rootGeneration) continue;
        }
        if (row.status === "pending" || row.status === "failed")
          await tx
            .update(integrationOutbox)
            .set({
              status: "pending",
              attempts: 0,
              retryFirstFailedAt: null,
              dueAt: now,
              retryAfter: null,
              lastErrorCode: null,
            })
            .where(eq(integrationOutbox.id, row.id));
        if (row.status === "unconfirmed" && row.reconcileLastErrorCode === "external_cause_blocked")
          await tx
            .update(integrationOutbox)
            .set({
              reconcileAttempts: 0,
              reconcileFirstFailedAt: null,
              reconcileDueAt: now,
              reconcileRetryAfter: null,
              reconcileLastErrorCode: null,
            })
            .where(eq(integrationOutbox.id, row.id));
      }
    },
  });
