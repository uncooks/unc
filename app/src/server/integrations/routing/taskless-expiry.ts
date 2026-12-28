import { tagEvidenceNeeded } from "../forge/tag-stage";
import { isDeepStrictEqual } from "node:util";
import {
  hasRetraction,
  readHeldOriginal,
  semanticOriginal,
  verifiedPendingCopies,
} from "./mutation-origin";
import { replayable } from "../forge/prompt-expiry";
import { z } from "zod";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  accounts,
  forgeCiHeadStates,
  forgeTagConfirmations,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  integrationSubjects,
  providerEventReceipts,
  tasks,
  taskSubscriptions,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "../forge/staged-fact-namespace";
import { lockRemoteRouting } from "../forge/remote-routing";
import { FORGE_ROUTING_REPOSITORY_PREFIX } from "../forge/remote-routing-owner";
import { isStagedForgeDelivery } from "./delivery-lane";
import { expireOutboxOps } from "../outbound/expiry";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import type {
  TasklessExpiryCandidate,
  TasklessExpiryEntry,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import {
  destinationFenceSortKey,
  lockDestinationAccess,
  lockRoutingAccountPrefix,
  withRoutingAuthorityPrefix,
} from "./access-fence";
import {
  decisionMembersWhere,
  expireDecisionCohort,
  expireDecisionMember,
  lockDecisionMembers,
  releasableDecisionSubscriptions,
  transferDecisionSubscriptions,
} from "./decision-group-state";
import { lockDecisionGroup } from "./decision-lock";
import { setDeliveryTask } from "./delivery-owner";
import { lockIdentityHoldKey } from "./identity-holds";
import type { InboxDelivery } from "./registry";
import { expireRoutingDelivery, RoutingRetry } from "./settlement";

// Keep dependent checks as point probes; pulling them into anti-joins can scan
// the full delivery/outbox tables before the bounded time-range walk.
const receiptUnreferenced = sql`NOT EXISTS (
  SELECT 1 FROM integration_inbox_deliveries d WHERE d.receipt_id = integration_receipts.id
  OFFSET 0
)`;

function inboxUnleased(now: SQL) {
  return sql`(CASE WHEN integration_inbox.connection_key = ${FORGE_STAGED_FACT_CONNECTION_KEY} THEN
    CASE WHEN jsonb_typeof(integration_inbox.access_target#>'{frozen,completion,retainThroughMs}') = 'number'
      THEN NOT EXISTS (SELECT 1 FROM forge_ci_head_states owed WHERE owed.id::text=integration_inbox.access_target#>>'{frozen,machine,ciHint,head}' AND owed.account_id=integration_inbox.account_id OFFSET 0)
      AND integration_inbox.access_target#>>'{frozen,completion,kind}' IN ('handed_off', 'deletion_cancelled')
        AND (integration_inbox.access_target#>>'{frozen,completion,retainThroughMs}')::numeric
          <= extract(epoch from ${now}::timestamptz) * 1000
      ELSE false END
    ELSE true END) AND NOT EXISTS (
    SELECT 1 FROM integration_inbox_deliveries d
    WHERE d.inbox_id = integration_inbox.id
      AND ((integration_inbox.access_target#>>'{frozen,mode}' = 'remote_ingress'
        AND (d.status <> 'settled' OR EXISTS (
          SELECT FROM task_input_mailbox m WHERE m.task_id=d.task_id AND
          (m.delivery_id=d.id OR m.presentation#>>'{obligation,originalId}'=d.id::text) AND
          (m.drained_at is null OR exists(select from pending_agent_inputs p where p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id offset 0))
        ) OR EXISTS (
          SELECT FROM tasks t WHERE t.id=d.task_id AND t.inbox_delivery_id=d.id AND
          (t.auto_start_requested_at IS NOT NULL OR (t.initial_assignment_handed_off_at is null and
            t.integration_provenance->'forgeAssignment' is not null and
            t.integration_provenance#>>'{forgeAssignment,refused}' is distinct from 'true'))
        ))) OR d.claim_until >= ${now} OR d.decision_claim_until >= ${now} OR EXISTS (
        SELECT 1 FROM integration_outbox o
        WHERE (o.delivery_id = d.id OR o.identity_hold_id = d.id)
          AND (o.claim_expires_at >= ${now} OR o.reconcile_claim_expires_at >= ${now}
            OR o.provider_dispatch_lease_until >= ${now}
            OR (o.destination#>'{coordinates,prompt}' is not null and o.status not in ('sent','superseded')))
        OFFSET 0
      ))
    OFFSET 0
  )`;
}

export function decisionExpiryMembers(db: AppDb | Tx, rootId: string) {
  return db
    .select()
    .from(integrationInboxDeliveries)
    .where(decisionMembersWhere(rootId))
    .orderBy(asc(integrationInboxDeliveries.id));
}

function identityCohortWhere(rootId: string, generation: number) {
  return and(
    eq(integrationInboxDeliveries.identityGeneration, generation),
    sql`(${integrationInboxDeliveries.id} = ${rootId} OR ${integrationInboxDeliveries.identityGroupId} = ${rootId})`,
  );
}

export function orderingSubscriptions(db: AppDb | Tx, rootId: string) {
  return db
    .select({ id: taskSubscriptions.id, taskId: taskSubscriptions.taskId })
    .from(taskSubscriptions)
    .where(eq(taskSubscriptions.orderingGroupId, rootId));
}

function deliveryByInbox(tx: Tx, id: string) {
  return tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.inboxId, id));
}

function linkedCiHeads(db: AppDb | Tx, deliveryId: string) {
  return db
    .select({ id: forgeCiHeadStates.id })
    .from(forgeCiHeadStates)
    .where(
      and(
        isNotNull(forgeCiHeadStates.outcomeDeliveryId),
        eq(forgeCiHeadStates.outcomeDeliveryId, deliveryId),
      ),
    )
    .orderBy(asc(forgeCiHeadStates.id));
}

function lockLinkedCiHeads(db: AppDb | Tx, deliveryId: string) {
  return linkedCiHeads(db, deliveryId).for("update", { skipLocked: true });
}

function cohortRootId(row: InboxDelivery) {
  return row.decisionGroupId ?? row.identityGroupId ?? row.id;
}

// Under the account fence, preserve both sides of the canonical handoff
// until a frozen deletion can install its own semantic tombstone.
async function retainHeldOrigin(tx: Tx, account: string, subject: string, deliveryId: string) {
  const held = await readHeldOriginal(tx, deliveryId);
  if (!held) return false;
  if (await hasRetraction(tx, held)) return true;

  // Preserve the canonical delivery and its receipt until the last verified
  // copy loses the ability to start work or a tombstone carries the proof.
  const proof = semanticOriginal(held.i);
  if (!proof) return false;
  const [slot] = await tx
    .select({
      tombstone: integrationSubjects.tombstone,
      content: integrationSubjects.winningContent,
    })
    .from(integrationSubjects)
    .where(
      and(
        eq(integrationSubjects.accountId, account),
        eq(integrationSubjects.provider, held.i.provider),
        eq(integrationSubjects.connectionKey, proof.repository),
        eq(integrationSubjects.subjectKey, subject),
        eq(integrationSubjects.canonicalDeliveryId, deliveryId),
        eq(integrationSubjects.handoff, "awaiting_identity"),
        isNull(integrationSubjects.taskId),
      ),
    );
  if (!slot || (slot.tombstone && isDeepStrictEqual(slot.content?.retractedOriginal, proof)))
    return false;
  if ((await verifiedPendingCopies(tx, held.i, false)).length) return true;
  return replayableOriginal(tx, account, subject, proof.repository, proof);
}

function replayableOriginal(
  tx: Tx,
  account: string,
  subject: string,
  repository: string,
  proof: { sender: string; semanticId: string; semanticHash: string },
) {
  const namespace = repository.slice(FORGE_ROUTING_REPOSITORY_PREFIX.length);
  return replayable(
    tx,
    account,
    sql`
    frozen#>>'{authority,provider}'=(${namespace}::jsonb->>1)
    and frozen#>>'{authority,repository,id}'=(${namespace}::jsonb->>3)
    and regexp_replace(substring(frozen#>>'{authority,repository,url}', '^(https?://[^/]+)'), '^(http://.*):80$', '\\1')=(${namespace}::jsonb->>2)
    and occurrence->>'subjectKey'=${subject} and occurrence#>>'{envelope,actor,providerUserId}'=${proof.sender}
    and occurrence#>>'{routing,semanticId}'=${proof.semanticId} and occurrence#>>'{routing,semanticHash}'=${proof.semanticHash}
  `,
  );
}

async function expireInbox(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const id = candidate.keys[0];
  if (!id) return false;
  const [snapshot] = await tx.select().from(integrationInbox).where(eq(integrationInbox.id, id));
  if (!snapshot) return false;
  const [observed] = await deliveryByInbox(tx, id);
  const staged = isStagedForgeDelivery(snapshot);
  if (staged && observed?.status !== "settled") return false;
  if (staged) await lockRemoteRouting(tx, snapshot);
  const rootId = observed ? cohortRootId(observed) : null;
  const decisionKey = observed?.decisionKey;
  const identityKey = observed?.identityKey;
  const cohortWhere =
    rootId && decisionKey
      ? decisionMembersWhere(rootId)
      : rootId && observed && identityKey
        ? identityCohortWhere(rootId, observed.identityGeneration)
        : eq(integrationInboxDeliveries.inboxId, id);
  const cohort = () =>
    tx
      .select()
      .from(integrationInboxDeliveries)
      .where(cohortWhere)
      .orderBy(...(decisionKey || identityKey ? [asc(integrationInboxDeliveries.id)] : []));

  await lockRoutingAccountPrefix(tx, [snapshot.accountId]);
  if (!observed) {
    if (await tagEvidenceNeeded(tx, snapshot)) return false;
    if (!(await guards.lock()) || (await deliveryByInbox(tx, id)).length) return false;
    return guards.delete();
  }

  const prelockMembers = await cohort();
  const prelockInboxes = await tx
    .select()
    .from(integrationInbox)
    .where(
      inArray(integrationInbox.id, [...new Set([id, ...prelockMembers.map((row) => row.inboxId)])]),
    );
  const byId = new Map(prelockInboxes.map((row) => [row.id, row]));
  const pendingStaged = (row: InboxDelivery) => {
    const inbox = byId.get(row.inboxId);
    return row.status !== "settled" && inbox && isStagedForgeDelivery(inbox);
  };
  if (prelockMembers.some(pendingStaged)) return false;
  const fences = prelockMembers
    .flatMap((row) => {
      const inbox = byId.get(row.inboxId);
      const projectId = row.destinationProjectId ?? row.createProjectId;
      return inbox && projectId ? [{ inbox, projectId, stage: "inbox_expiry" }] : [];
    })
    .sort((a, b) => destinationFenceSortKey(a).localeCompare(destinationFenceSortKey(b)));
  await withRoutingAuthorityPrefix(tx, async () => {
    for (const fence of fences) await lockDestinationAccess(tx, fence);
  });
  if (decisionKey) await lockDecisionGroup(tx, decisionKey);
  else if (identityKey) await lockIdentityHoldKey(tx, identityKey);

  const discovered = await cohort();
  const lockScope = (row: InboxDelivery) =>
    JSON.stringify([
      row.id,
      row.inboxId,
      row.createProjectId,
      row.destinationProjectId,
      row.decisionKey,
      row.decisionGroupId,
      row.decisionGeneration,
      row.identityKey,
      row.identityGroupId,
      row.identityGeneration,
    ]);
  const prepared = new Set(prelockMembers.map(lockScope));
  if (discovered.some((row) => !prepared.has(lockScope(row)))) return false;
  const holders = decisionKey && rootId ? await orderingSubscriptions(tx, rootId) : [];
  const taskIds = new Set(holders.map((row) => row.taskId));
  for (const row of discovered) {
    const owner = row.taskId ?? byId.get(row.inboxId)?.taskId;
    if (owner) taskIds.add(owner);
  }
  const lockedTasks = await lockTaskBatch(tx, taskIds, { skipLocked: true });
  const lockedTaskIds = new Set(lockedTasks.map((task) => task.id));
  const skippedTaskIds = [...taskIds].filter((taskId) => !lockedTaskIds.has(taskId));
  // Defer on a busy owner before taking any head or delivery locks. A task
  // that has been deleted no longer participates in the owner prefix.
  if (
    skippedTaskIds.length &&
    (
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, skippedTaskIds))
        .limit(1)
    ).length
  )
    return false;

  // CI settlement can rearm the delivery while holding the head. Acquire the
  // dependent head in the same order rather than waiting in the SET NULL FK.
  const lockedCiHeads = await lockLinkedCiHeads(tx, observed.id);
  const discoveredRoot = discovered.find((row) => row.id === rootId);
  const members =
    decisionKey && discoveredRoot
      ? await lockDecisionMembers(tx, discoveredRoot, { skipLocked: true })
      : await cohort().for("update", { skipLocked: true });
  // A partial cohort cannot authorize lease checks, promotion, or unlinking.
  const lockedMemberIds = new Set(members.map((row) => row.id));
  const currentMembers = await tx
    .select({ id: integrationInboxDeliveries.id, mirror: integrationInbox.taskId })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(cohortWhere);
  const mirrors = new Map(currentMembers.map(({ id, mirror }) => [id, mirror]));
  const owners = new Map(members.map(({ id, taskId }) => [id, taskId ?? mirrors.get(id) ?? null]));
  if (currentMembers.some((row) => !lockedMemberIds.has(row.id)) || members.some(pendingStaged))
    return false;
  if (
    members.some((row) => {
      const owner = owners.get(row.id);
      return !prepared.has(lockScope(row)) || (owner && !lockedTaskIds.has(owner));
    })
  )
    return false;
  const live = members.find((row) => row.id === observed.id);
  if (!live || live.inboxId !== id || cohortRootId(live) !== rootId) return false;
  // A linked head may be busy or a new link may have committed before the
  // delivery lock. Defer rather than acquiring a head after the delivery;
  // the delivery lock now fences new links.
  const lockedCiHeadIds = new Set(lockedCiHeads.map((head) => head.id));
  if ((await linkedCiHeads(tx, live.id)).some((head) => !lockedCiHeadIds.has(head.id)))
    return false;
  if (mirrors.get(live.id)) return false;
  if (live.taskId) {
    // Verify the actual owner before aging out a row written without the mirror.
    await setDeliveryTask(tx, live.id, live.taskId);
    return false;
  }
  if (!(await guards.lock())) return false;
  if (
    staged &&
    snapshot.subjectKey &&
    (live.identityKey
      ? await retainHeldOrigin(tx, snapshot.accountId, snapshot.subjectKey, live.id)
      : await hasRetraction(tx, { i: snapshot, d: live }))
  )
    return false;
  const root = members.find((row) => row.id === rootId);
  // Decision leases are rooted and protect every member; expiry must not invalidate a live drain.
  const [leased] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(
      and(
        inArray(
          integrationInboxDeliveries.id,
          members.map((row) => row.id),
        ),
        sql`(${integrationInboxDeliveries.decisionClaimUntil} >= ${guards.now}
        OR (${integrationInboxDeliveries.taskId} IS NULL AND ${integrationInboxDeliveries.claimUntil} >= ${guards.now}))`,
      ),
    )
    .limit(1);
  if (leased) return false;
  const outbox = await tx
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(
      or(eq(integrationOutbox.deliveryId, live.id), eq(integrationOutbox.identityHoldId, live.id)),
    );
  if (
    outbox.length &&
    !(await expireOutboxOps(
      tx,
      outbox.map((op) => op.id),
      guards.now,
    ))
  )
    return false;
  if (root?.id === live.id && (root.decisionState || root.identityKey))
    await expireDecisionCohort(tx, root, members, owners, guards.now);
  else if (root?.decisionState && live.decisionSequence !== null) {
    if (!(await expireDecisionMember(tx, root, live, guards.now))) return false;
  } else if (!(await expireRoutingDelivery(tx, live, guards.now))) return false;

  if (!(await guards.delete())) throw new RoutingRetry("expiry_owner_changed");
  return true;
}

async function expireReceipt(
  _tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const id = candidate.keys[0];
  if (!id) return false;
  if (!(await guards.lock())) return false;
  // A delivery protects its receipt even before an old writer's owner is mirrored.
  return guards.delete();
}

function subjectUnreferenced() {
  // A scoped slot can belong to a pending original even before any attempt
  // has committed a canonical delivery. Match the frozen repository, not a credential key.
  // Persisted clone URLs can retain an explicit HTTP :80; URL.origin folds it.
  const origin = sql`regexp_replace(
    substring(i.access_target#>>'{frozen,authority,repository,url}', '^(https?://[^/]+)'),
    '^(http://.*):80$', '\\1'
  )`;
  return sql`NOT EXISTS (
    SELECT 1 FROM integration_inbox_deliveries d
    JOIN integration_inbox i ON i.id = d.inbox_id
    WHERE d.id = integration_subjects.canonical_delivery_id
      AND d.status <> 'settled' AND i.access_target#>>'{frozen,mode}' = 'remote_ingress'
    OFFSET 0
  ) AND (CASE
    WHEN integration_subjects.connection_key LIKE ${FORGE_ROUTING_REPOSITORY_PREFIX + "%"}
    THEN NOT EXISTS (
      SELECT 1 FROM integration_inbox i
      JOIN integration_inbox_deliveries d ON d.inbox_id = i.id
      WHERE i.account_id = integration_subjects.account_id
        AND i.provider = integration_subjects.provider
        AND i.subject_key = integration_subjects.subject_key
        AND i.event_class IN ('fresh', 'state_fact')
        AND i.access_target#>>'{frozen,mode}' = 'remote_ingress'
        AND d.status <> 'settled'
        AND substring(integration_subjects.connection_key FROM ${FORGE_ROUTING_REPOSITORY_PREFIX.length + 1}::int)::jsonb =
          jsonb_build_array(
            i.account_id, i.provider, ${origin},
            i.access_target#>>'{frozen,authority,repository,id}'
          )
      OFFSET 0
    )
    ELSE true
  END)`;
}

async function expireSubject(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [accountId, , connectionKey] = candidate.keys;
  if (!accountId || !connectionKey) return false;
  if (connectionKey.startsWith(FORGE_ROUTING_REPOSITORY_PREFIX)) {
    // First bind and staged routing hold this account row FOR UPDATE. Do not
    // delete a slot on a snapshot from before a matching attempt was admitted.
    const [account] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for("share", { skipLocked: true });
    if (!account || !(await guards.lock())) return false;
    const [, provider, , subject] = candidate.keys;
    const [row] = await tx
      .select()
      .from(integrationSubjects)
      .where(
        and(
          eq(integrationSubjects.accountId, accountId),
          eq(integrationSubjects.provider, provider ?? ""),
          eq(integrationSubjects.connectionKey, connectionKey),
          eq(integrationSubjects.subjectKey, subject ?? ""),
        ),
      );
    if (
      row?.handoff === "awaiting_identity" &&
      row.canonicalDeliveryId &&
      (await retainHeldOrigin(tx, accountId, row.subjectKey, row.canonicalDeliveryId))
    )
      return false;
    const disposed = z
      .object({
        semanticId: z.string(),
        semanticHash: z.string(),
        sender: z.string(),
        subject: z.string(),
      })
      .safeParse(row?.winningContent?.retiredOriginal).data;
    if (disposed) {
      if (await replayableOriginal(tx, accountId, disposed.subject, connectionKey, disposed))
        return false;
      if (
        (
          await tx.execute(
            sql`select 1 from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.account_id=${accountId} and i.provider=${provider} and i.subject_key=${disposed.subject} and i.access_target#>>'{frozen,routing,semanticHash}'=${disposed.semanticHash} and d.status<>'settled' limit 1`,
          )
        ).rows.length
      )
        return false;
    }
    const proof = z
      .object({ semanticId: z.string(), semanticHash: z.string(), sender: z.string() })
      .safeParse(row?.winningContent?.retractedOriginal).data;
    if (
      row?.provider === "github" &&
      row.tombstone &&
      proof &&
      (await replayableOriginal(tx, accountId, row.subjectKey, connectionKey, proof))
    )
      return false;
  }
  return (await guards.lock()) && guards.delete();
}

const planRootId = "00000000-0000-4000-8000-000000000001";

export const routingTasklessExpiryEntries = [
  {
    table: integrationInbox,
    keyColumns: [integrationInbox.id],
    createdColumn: integrationInbox.createdAt,
    ownerFree: sql`task_id IS NULL AND (integration_inbox.access_target#>>'{frozen,mode}') IS DISTINCT FROM 'pinned_machine'`,
    retained: sql`task_id IS NULL AND integration_inbox.access_target#>>'{frozen,mode}' = 'pinned_machine'`,
    discoveryPredicate: inboxUnleased,
    handler: expireInbox,
    planCases: () => [
      {
        key: "taskless-expiry:integration_inbox:decision-members",
        build: (db: AppDb) => sql`${decisionExpiryMembers(db, planRootId)}`,
        selectiveOn: [
          "integration_inbox_deliveries.id",
          "integration_inbox_deliveries.decision_group_id",
        ],
      },
      {
        key: "taskless-expiry:integration_inbox:lock-ci-heads",
        build: (db: AppDb) => sql`${lockLinkedCiHeads(db, planRootId)}`,
        selectiveOn: ["forge_ci_head_states.outcome_delivery_id"],
      },
      {
        key: "taskless-expiry:integration_inbox:ordering-subscriptions",
        build: (db: AppDb) => sql`${orderingSubscriptions(db, planRootId)}`,
        selectiveOn: ["task_subscriptions.ordering_group_id"],
      },
      {
        key: "taskless-expiry:integration_inbox:ordering-transfer",
        build: (db: AppDb) => transferDecisionSubscriptions(db, planRootId, null).getSQL(),
        selectiveOn: ["task_subscriptions.ordering_group_id"],
      },
      {
        key: "taskless-expiry:integration_inbox:ordering-release",
        build: (db: AppDb) => sql`${releasableDecisionSubscriptions(db, planRootId)}`,
        selectiveOn: ["task_subscriptions.ordering_group_id"],
      },
    ],
  },
  {
    table: integrationReceipts,
    keyColumns: [integrationReceipts.id],
    createdColumn: integrationReceipts.createdAt,
    ownerFree: sql`owner_task_id IS NULL`,
    afterPagePredicate: () => receiptUnreferenced,
    handler: expireReceipt,
  },
  {
    table: integrationSubjects,
    keyColumns: [
      integrationSubjects.accountId,
      integrationSubjects.provider,
      integrationSubjects.connectionKey,
      integrationSubjects.subjectKey,
    ],
    createdColumn: integrationSubjects.createdAt,
    ownerFree: sql`task_id IS NULL`,
    discoveryPredicate: subjectUnreferenced,
    handler: expireSubject,
  },
  {
    table: providerEventReceipts,
    keyColumns: [providerEventReceipts.id],
    createdColumn: providerEventReceipts.receivedAt,
    ownerFree: sql`task_id IS NULL`,
    leaseColumns: [providerEventReceipts.repairClaimUntil],
  },
  {
    table: forgeTagConfirmations,
    keyColumns: [forgeTagConfirmations.id],
    createdColumn: forgeTagConfirmations.createdAt,
    ownerFree: sql`task_id IS NULL`,
    leaseColumns: [forgeTagConfirmations.claimUntil],
  },
] satisfies readonly TasklessExpiryEntry[];
