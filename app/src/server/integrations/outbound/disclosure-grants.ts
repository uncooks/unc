import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import type {
  DisclosureBinding,
  DisclosureScope,
  OutboxOpPayload,
  OutboxOpType,
  DisclosureConsentSnapshot,
  DisclosureEntity,
  DisclosureMessageRef,
  DisclosureUnfurlRef,
  OutboxDestinationSnapshot,
} from "@/server/db/json-types";
import {
  integrationDisclosureGrants,
  integrationOutbox,
  projects,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { isEligibleUncUser } from "../routing/eligibility";
import type { OutboxRow } from "../routing/registry";
import { readOutboundNotice } from "./notice-kinds";
import { enqueueOutboxOp, type EnqueueOutboxInput } from "./enqueue";
import { OutboxError, markOutboxBearingTx } from "./errors";
import {
  cancelRevokedDisclosureRoots,
  prelockDisclosureRoots,
  DISCLOSURE_ROOT_REDACTION,
} from "./disclosure-roots";
import { ensureRoutingProviders } from "../routing/providers";

export type DisclosureGrant = typeof integrationDisclosureGrants.$inferSelect;
const entitySchema = z.strictObject({
  kind: z.enum(["task", "document", "result_attempt", "summary_draft"]),
  id: z.string().min(1).max(512),
  revision: z.string().min(1).max(512),
});
export interface CreateDisclosureGrantInput {
  taskId: string;
  ownerUserId: string;
  sourceChannelId: string;
  generation: number;
  purpose: "result" | "summary";
  scope?: DisclosureScope;
  target: DisclosureEntity;
  coveredEntities: DisclosureEntity[];
  consentSnapshot?: DisclosureConsentSnapshot;
  destinationChannelIds: string[];
  idempotencyKey: string;
}

/** Source ownership, current membership and exact attached public destinations are creation authority. */
export async function createDisclosureGrant(
  tx: Tx,
  input: CreateDisclosureGrantInput,
): Promise<DisclosureGrant> {
  markOutboxBearingTx(tx);
  const parsedScope = z
    .strictObject({ kind: z.literal("exact_revision") })
    .safeParse(input.scope ?? { kind: "exact_revision" });
  if (!parsedScope.success) throw new OutboxError("invalid_payload");
  const scope = parsedScope.data;
  if (
    !Number.isSafeInteger(input.generation) ||
    input.generation < 1 ||
    !input.idempotencyKey ||
    input.idempotencyKey.length > 512 ||
    !entitySchema.safeParse(input.target).success ||
    input.target.kind !== (input.purpose === "result" ? "result_attempt" : "summary_draft") ||
    !z.array(entitySchema).max(1000).safeParse(input.coveredEntities).success ||
    !input.destinationChannelIds.length ||
    input.destinationChannelIds.length > 100
  )
    throw new OutboxError("invalid_payload");
  const [readTask] = await tx
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId));
  if (
    !readTask ||
    !(await isEligibleUncUser(tx, {
      accountId: readTask.accountId,
      projectId: readTask.projectId,
      userId: input.ownerUserId,
    }))
  )
    throw new OutboxError("destination_unauthorized");
  await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  const ids = [...new Set([input.sourceChannelId, ...input.destinationChannelIds])].sort();
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, input.taskId), inArray(taskChannels.id, ids)))
    .orderBy(taskChannels.id)
    .for("share");
  const source = channels.find((channel) => channel.id === input.sourceChannelId);
  if (
    !source ||
    source.status === "closed" ||
    source.privacy !== "private" ||
    source.ownerUserId !== input.ownerUserId
  )
    throw new OutboxError("destination_unauthorized");
  const destinations = [...new Set(input.destinationChannelIds)].sort();
  if (
    destinations.some(
      (id) =>
        !channels.some(
          (channel) =>
            channel.id === id &&
            channel.status !== "closed" &&
            channel.privacy === "public" &&
            !channel.side &&
            (input.purpose === "summary" || channel.result),
        ),
    )
  )
    throw new OutboxError("destination_unauthorized");
  const values = {
    ...input,
    scope,
    accountId: readTask.accountId,
    destinationChannelIds: destinations,
    coveredEntities: input.coveredEntities,
  };
  const [created] = await tx
    .insert(integrationDisclosureGrants)
    .values(values)
    .onConflictDoNothing()
    .returning();
  const [row] = created
    ? [created]
    : await tx
        .select()
        .from(integrationDisclosureGrants)
        .where(
          and(
            eq(integrationDisclosureGrants.taskId, input.taskId),
            eq(integrationDisclosureGrants.idempotencyKey, input.idempotencyKey),
          ),
        );
  if (
    !row ||
    row.ownerUserId !== input.ownerUserId ||
    row.sourceChannelId !== input.sourceChannelId ||
    row.generation !== input.generation ||
    row.purpose !== input.purpose ||
    !isDeepStrictEqual(row.scope, scope) ||
    JSON.stringify(row.destinationChannelIds) !== JSON.stringify(destinations) ||
    !sameEntity(row.target, input.target) ||
    !sameCoverage(row.coveredEntities, input.coveredEntities)
  )
    throw new OutboxError("invalid_payload");
  if (row.revokedAt) throw new OutboxError("disclosure_revoked");
  return row;
}
function sameEntity(a: DisclosureEntity, b: DisclosureEntity) {
  return a.kind === b.kind && a.id === b.id && a.revision === b.revision;
}
function sameCoverage(a: DisclosureEntity[], b: DisclosureEntity[]) {
  const identity = (values: DisclosureEntity[]) =>
    JSON.stringify(
      values.map((entity) => JSON.stringify([entity.kind, entity.id, entity.revision])).sort(),
    );
  return identity(a) === identity(b);
}

/** Task ownership precedes the grant lock everywhere, including provider settlement and revoke. */
export async function lockDisclosureGrant(
  tx: Tx,
  binding: DisclosureBinding,
  taskId: string,
): Promise<DisclosureGrant> {
  const [grant] = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.id, binding.grantId),
        eq(integrationDisclosureGrants.taskId, taskId),
      ),
    )
    .for("update");
  if (!grant || grant.generation !== binding.generation)
    throw new OutboxError("destination_unauthorized");
  return grant;
}

/** Read-only cleanup/reconcile provenance; this does not mint ordinary-send authority. */
export async function readDisclosureProvenance(
  tx: Tx,
  op: OutboxRow,
): Promise<DisclosureGrant | null> {
  if (!op.disclosureGrantId || op.disclosureGeneration === null || !op.taskId || !op.channelId)
    return null;
  const [stored] = await tx.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id));
  if (
    !stored ||
    ![
      "accountId",
      "projectId",
      "taskId",
      "channelId",
      "subjectKind",
      "op",
      "disclosureGrantId",
      "disclosureGeneration",
      "destination",
      "payload",
      "idempotencyKey",
    ].every((key) => isDeepStrictEqual(stored[key as keyof OutboxRow], op[key as keyof OutboxRow]))
  )
    return null;
  const [grant] = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.id, op.disclosureGrantId),
        eq(integrationDisclosureGrants.taskId, op.taskId),
        eq(integrationDisclosureGrants.accountId, op.accountId),
      ),
    );
  if (
    !grant ||
    grant.generation !== op.disclosureGeneration ||
    !grant.destinationChannelIds.includes(op.channelId)
  )
    return null;
  if (op.op === "delete") {
    if (
      !("op" in op.payload) ||
      op.payload.op !== "delete" ||
      (op.payload.redactText !== undefined &&
        op.payload.redactText !== DISCLOSURE_ROOT_REDACTION) ||
      !grant.postedMessages.some(
        (ref) =>
          ref.channelId === op.channelId &&
          ref.providerMessageId ===
            ("providerMessageId" in op.payload ? op.payload.providerMessageId : null) &&
          ref.deleteOpId === op.id,
      )
    )
      return null;
  }
  return grant;
}
export async function assertDisclosureSend(tx: Tx, op: OutboxRow): Promise<void> {
  if (!op.disclosureGrantId) return;
  if (!op.taskId || op.disclosureGeneration === null || !op.channelId)
    throw new OutboxError("destination_unauthorized");
  const grant = await lockDisclosureGrant(
    tx,
    { grantId: op.disclosureGrantId, generation: op.disclosureGeneration },
    op.taskId,
  );
  if (!grant.destinationChannelIds.includes(op.channelId) || grant.accountId !== op.accountId)
    throw new OutboxError("destination_unauthorized");
  if (op.op === "delete") {
    if (!(await readDisclosureProvenance(tx, op)))
      throw new OutboxError("destination_unauthorized");
    return;
  }
  if (grant.revokedAt) throw new OutboxError("disclosure_revoked");
  const [source] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, grant.sourceChannelId), eq(taskChannels.taskId, grant.taskId)))
    .for("share");
  const [project] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, grant.taskId));
  if (
    !source ||
    source.status === "closed" ||
    source.privacy !== "private" ||
    source.ownerUserId !== grant.ownerUserId ||
    !project ||
    !(await isEligibleUncUser(tx, {
      accountId: grant.accountId,
      projectId: project.projectId,
      userId: grant.ownerUserId,
    }))
  )
    throw new OutboxError("destination_unauthorized");
}

export async function authorizeDisclosureEnqueue(
  tx: Tx,
  binding: DisclosureBinding,
  taskId: string,
  channelId: string,
  _consumer?: { op: OutboxOpType; payload: OutboxOpPayload },
): Promise<void> {
  const grant = await lockDisclosureGrant(tx, binding, taskId);
  if (grant.revokedAt) throw new OutboxError("disclosure_revoked");
  if (!grant.destinationChannelIds.includes(channelId))
    throw new OutboxError("destination_unauthorized");
  const [source] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, grant.sourceChannelId), eq(taskChannels.taskId, taskId)))
    .for("share");
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (
    !source ||
    source.status === "closed" ||
    source.privacy !== "private" ||
    source.ownerUserId !== grant.ownerUserId ||
    !task ||
    !(await isEligibleUncUser(tx, {
      accountId: grant.accountId,
      projectId: task.projectId,
      userId: grant.ownerUserId,
    }))
  )
    throw new OutboxError("destination_unauthorized");
}

export function enqueueDisclosureOutbox(
  tx: Tx,
  input: EnqueueOutboxInput & { disclosure: DisclosureBinding },
): Promise<OutboxRow>;
export function enqueueDisclosureOutbox(
  tx: Tx,
  input: EnqueueOutboxInput & { disclosure: DisclosureBinding },
  options: { skipRevoked: true },
): Promise<OutboxRow | null>;
export async function enqueueDisclosureOutbox(
  tx: Tx,
  input: EnqueueOutboxInput & { disclosure: DisclosureBinding },
  options?: { skipRevoked: true },
): Promise<OutboxRow | null> {
  if (!("channelId" in input.subject) || !["post", "result_card", "update"].includes(input.op))
    throw new OutboxError("invalid_payload");
  await tx.select().from(tasks).where(eq(tasks.id, input.subject.taskId)).for(TASK_ROW_LOCK);
  const grant = await lockDisclosureGrant(tx, input.disclosure, input.subject.taskId);
  if (grant.revokedAt) {
    if (options?.skipRevoked) return null;
    throw new OutboxError("disclosure_revoked");
  }
  if (!grant.destinationChannelIds.includes(input.subject.channelId))
    throw new OutboxError("destination_unauthorized");
  return enqueueOutboxOp(tx, input);
}

async function enqueueDelete(
  tx: Tx,
  grant: DisclosureGrant,
  ref: DisclosureMessageRef,
  source: OutboxRow,
): Promise<DisclosureMessageRef> {
  // Forge Result comments retain provenance but have no withdrawal operation.
  if (
    source.op === "result_card" &&
    (source.destination.provider === "github" || source.destination.provider === "gitlab")
  )
    return ref;
  const notice = readOutboundNotice(source);
  if (notice?.kind.enqueueCleanup) {
    const cleanup = await notice.kind.enqueueCleanup(tx, { op: source, data: notice.data });
    return { ...ref, deleteOpId: cleanup.id };
  }
  const idempotencyKey = `disclosure-delete:${createHash("sha256")
    .update(JSON.stringify([grant.id, ref.outboxId, ref.channelId, ref.providerMessageId]))
    .digest("hex")}`;
  const id = ref.deleteOpId ?? randomUUID();
  const destination: OutboxDestinationSnapshot = {
    ...source.destination,
    coordinates: source.receipt?.coordinates ?? source.destination.coordinates,
  };
  const [created] = await tx
    .insert(integrationOutbox)
    .values({
      id,
      accountId: grant.accountId,
      projectId: source.projectId,
      taskId: grant.taskId,
      channelId: ref.channelId,
      subjectKind: "task_channel",
      destination,
      op: "delete",
      payload: { op: "delete", providerMessageId: ref.providerMessageId },
      actor: { kind: "system" },
      idempotencyKey,
      disclosureGrantId: grant.id,
      disclosureGeneration: grant.generation,
      accessRevision: source.accessRevision,
      bindingRevision: source.bindingRevision,
      dueAt: dbNow(),
    })
    .onConflictDoNothing()
    .returning();
  const [existing] = created
    ? [created]
    : await tx
        .select({ id: integrationOutbox.id })
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, grant.accountId),
            eq(integrationOutbox.idempotencyKey, idempotencyKey),
          ),
        );
  if (!existing) throw new OutboxError("outbox_failed");
  if (created) wakeDueWorkJobs(["integration-outbox-dispatch"]);
  return { ...ref, deleteOpId: existing.id };
}

/** Called with task/channel/outbox settlement locks; successful outcomes survive grant revocation. */
export async function recordDisclosureOutcome(
  tx: Tx,
  op: OutboxRow,
  providerMessageId: string,
  receipt: OutboxRow["receipt"],
): Promise<void> {
  if (
    !op.disclosureGrantId ||
    op.disclosureGeneration === null ||
    !op.taskId ||
    !op.channelId ||
    op.op === "delete"
  )
    return;
  const [storedGrant] = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.id, op.disclosureGrantId),
        eq(integrationDisclosureGrants.taskId, op.taskId),
      ),
    )
    .for("update");
  // A registered outcome consumer retains and withdraws the exact late post even after grant removal.
  if (
    (!storedGrant || storedGrant.generation !== op.disclosureGeneration) &&
    readOutboundNotice(op)?.kind.enqueueCleanup
  )
    return;
  if (!storedGrant || storedGrant.generation !== op.disclosureGeneration)
    throw new OutboxError("destination_unauthorized");
  const grant = storedGrant;
  let refs = [...grant.postedMessages];
  let ref = refs.find(
    (value) => value.channelId === op.channelId && value.providerMessageId === providerMessageId,
  );
  if (!ref) {
    ref = { outboxId: op.id, channelId: op.channelId, providerMessageId, deleteOpId: null };
    refs.push(ref);
  }
  if (grant.revokedAt) {
    const [original] =
      ref.outboxId === op.id
        ? [{ ...op, receipt }]
        : await tx.select().from(integrationOutbox).where(eq(integrationOutbox.id, ref.outboxId));
    if (!original) throw new OutboxError("outbox_failed");
    const updated = await enqueueDelete(tx, grant, ref, original);
    refs = refs.map((value) => (value === ref ? updated : value));
  }
  await tx
    .update(integrationDisclosureGrants)
    .set({ postedMessages: refs })
    .where(eq(integrationDisclosureGrants.id, grant.id));
}

export type DisclosureRevokeHook = (tx: Tx, grant: DisclosureGrant) => Promise<void>;
const revokeHooks = new Set<DisclosureRevokeHook>();
/** Hooks persist restricted-unfurl convergence in the revoke transaction; failure rolls back cleanup and revocation. */
export function registerDisclosureRevokeHook(hook: DisclosureRevokeHook): () => void {
  revokeHooks.add(hook);
  return () => {
    revokeHooks.delete(hook);
  };
}
async function runRevokeHooks(tx: Tx, grant: DisclosureGrant): Promise<void> {
  ensureRoutingProviders();
  for (const hook of revokeHooks) await hook(tx, grant);
}

/** The caller holds the task fence; source closure consumes every live owner disclosure atomically. */
export async function revokeSourceDisclosureGrants(
  tx: Tx,
  source: { taskId: string; id: string; ownerUserId: string | null; privacy: string },
): Promise<void> {
  if (source.privacy !== "private" || !source.ownerUserId) return;
  const grants = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.taskId, source.taskId),
        eq(integrationDisclosureGrants.sourceChannelId, source.id),
        eq(integrationDisclosureGrants.ownerUserId, source.ownerUserId),
        isNull(integrationDisclosureGrants.revokedAt),
      ),
    )
    .orderBy(integrationDisclosureGrants.id);
  for (const grant of grants)
    await revokeDisclosureGrant(tx, {
      grantId: grant.id,
      generation: grant.generation,
      ownerUserId: source.ownerUserId,
    });
}

export async function revokeDisclosureGrant(
  tx: Tx,
  input: { grantId: string; generation: number; ownerUserId: string },
): Promise<DisclosureGrant> {
  markOutboxBearingTx(tx);
  const [snapshot] = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(eq(integrationDisclosureGrants.id, input.grantId));
  if (!snapshot) throw new OutboxError("destination_unauthorized");
  await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
  const grant = await lockDisclosureGrant(tx, input, snapshot.taskId);
  if (grant.ownerUserId !== input.ownerUserId) throw new OutboxError("destination_unauthorized");
  const roots = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.taskId, grant.taskId),
        eq(integrationOutbox.disclosureGrantId, grant.id),
        eq(integrationOutbox.op, "create_root"),
        inArray(integrationOutbox.status, ["pending", "failed"]),
      ),
    );
  await prelockDisclosureRoots(tx, grant.taskId, roots);
  await cancelRevokedDisclosureRoots(tx, roots);
  const revokedAt = grant.revokedAt ?? (await dueWorkTime(tx));
  await tx
    .update(integrationDisclosureGrants)
    .set({ revokedAt })
    .where(eq(integrationDisclosureGrants.id, grant.id));
  // Sending/ambiguous rows retain their tokens and markers until settlement or reconciliation.
  await tx
    .update(integrationOutbox)
    .set({
      status: "superseded",
      dueAt: null,
      claimToken: null,
      claimExpiresAt: null,
      lastErrorCode: "disclosure_revoked",
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(integrationOutbox.taskId, grant.taskId),
        eq(integrationOutbox.disclosureGrantId, grant.id),
        inArray(integrationOutbox.status, ["pending", "failed"]),
        inArray(integrationOutbox.op, ["create_root", "post", "result_card", "update"]),
      ),
    )
    .returning({
      accountId: integrationOutbox.accountId,
      projectId: integrationOutbox.projectId,
      taskId: integrationOutbox.taskId,
    });
  const refs: DisclosureMessageRef[] = [];
  for (const ref of grant.postedMessages) {
    const [source] = await tx
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, ref.outboxId));
    if (!source) throw new OutboxError("outbox_failed");
    refs.push(await enqueueDelete(tx, grant, ref, source));
  }
  const [updated] = await tx
    .update(integrationDisclosureGrants)
    .set({ postedMessages: refs })
    .where(eq(integrationDisclosureGrants.id, grant.id))
    .returning();
  if (!updated) throw new OutboxError("outbox_failed");
  await runRevokeHooks(tx, updated);
  return updated;
}

export async function findDisclosureGrantCoverage(
  tx: Tx,
  input: {
    taskId: string;
    channelId: string;
    purpose?: DisclosureGrant["purpose"];
    entity: DisclosureEntity;
  },
): Promise<DisclosureGrant | null> {
  const grants = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.taskId, input.taskId),
        isNull(integrationDisclosureGrants.revokedAt),
        sql`${integrationDisclosureGrants.scope}->>'kind' = 'exact_revision'`,
        input.purpose ? eq(integrationDisclosureGrants.purpose, input.purpose) : undefined,
      ),
    );
  return (
    grants.find(
      (grant) =>
        grant.destinationChannelIds.includes(input.channelId) &&
        (sameEntity(grant.target, input.entity) ||
          grant.coveredEntities.some((entity) => sameEntity(entity, input.entity))),
    ) ?? null
  );
}
export async function recordDisclosureUnfurl(
  tx: Tx,
  input: DisclosureBinding & { ref: DisclosureUnfurlRef },
): Promise<void> {
  markOutboxBearingTx(tx);
  const [snapshot] = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(eq(integrationDisclosureGrants.id, input.grantId));
  if (!snapshot) throw new OutboxError("destination_unauthorized");
  await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
  const grant = await lockDisclosureGrant(tx, input, snapshot.taskId);
  if (!grant.destinationChannelIds.includes(input.ref.channelId))
    throw new OutboxError("destination_unauthorized");
  const richUnfurls = grant.richUnfurls.some((ref) => ref.projectionId === input.ref.projectionId)
    ? grant.richUnfurls
    : [...grant.richUnfurls, input.ref];
  const [updated] = await tx
    .update(integrationDisclosureGrants)
    .set({ richUnfurls })
    .where(eq(integrationDisclosureGrants.id, grant.id))
    .returning();
  if (updated?.revokedAt) await runRevokeHooks(tx, updated);
}
