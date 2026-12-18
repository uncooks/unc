import { lockedCiOwners } from "./ci-pinned-owners";
import { lockPinnedCiProjection } from "./ci-handoff";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeCiHeadStates as heads,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  pendingAgentInputs as inputs,
  tasks,
  taskInputMailbox as mail,
} from "@/server/db/schema";
import { retireUnsent } from "@/server/engine/input-transport";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { forgeCiPayloadSchema } from "./contracts";
import { MACHINE_MODE, REQUEST_KEY } from "./machine-inbox";
import {
  machineReceiptSchema,
  saveMachineReceipt,
  validQueue,
  machineGuard,
} from "./machine-progress";
import { requestSchema } from "./request-fence";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";

export async function drainMachine(tx: Tx, account: string, ids: string[]) {
  if (!ids.length) return;
  const owners = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.projectId, ids))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { noWait: true });
  const retiring = new Set(owners.map((t) => t.id));
  const queue = await tx
    .select({ row: inputs, i: inbox })
    .from(inputs)
    .innerJoin(work, eq(inputs.integrationDeliveryId, work.id))
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(inbox.accountId, account),
        inArray(inputs.taskId, [...retiring]),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'=${MACHINE_MODE}`,
      ),
    )
    .orderBy(inputs.id)
    .for("update", { noWait: true });
  for (const { row, i } of queue) {
    const m = machineReceiptSchema.parse(i.accessTarget.frozen);
    const r = m.recipients.find((r) => r.taskId === row.taskId);
    const guard = machineGuard(row);
    if (
      !r ||
      !ids.includes(r.projectId) ||
      !guard ||
      !validQueue(r, guard.deliveryId, row) ||
      guard.attempt?.phase === "possible_send"
    )
      continue;
    await retireUnsent(tx, row);
  }
  const samples = await tx
    .select()
    .from(heads)
    .where(
      and(
        eq(heads.accountId, account),
        eq(heads.provider, "gitlab"),
        sql`${heads.projectIds} && ${sql.param(ids)}::text[]`,
      ),
    );
  const surviving = new Set<string>();
  for (const h of samples) {
    if (
      h.projectIds.some((id) => !ids.includes(id)) ||
      (await lockedCiOwners(tx, { ...h, projectIds: [] }, "retain", ids)).liveWitness
    )
      surviving.add(h.id);
  }
  const publish = await lockPinnedCiProjection(tx, samples);
  const affected = await tx
    .select()
    .from(heads)
    .where(and(eq(heads.accountId, account), sql`${heads.projectIds} && ${sql.param(ids)}::text[]`))
    .orderBy(heads.id)
    .for("update", { noWait: true });
  const rows = await tx
    .select({ i: inbox, d: work })
    .from(inbox)
    .innerJoin(work, eq(work.inboxId, inbox.id))
    .where(
      and(
        eq(inbox.accountId, account),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'=${MACHINE_MODE} and (
 ${inArray(sql`${inbox.payload}->>'projectId'`, ids)} or
 ${inArray(
   sql`${inbox.accessTarget}#>>'{frozen,head}'`,
   affected.map((h) => h.id),
 )} or
 exists(select from jsonb_array_elements(${inbox.accessTarget}#>'{frozen,recipients}') r where ${inArray(sql`r->>'projectId'`, ids)}) or
 exists(select from jsonb_array_elements(${inbox.payload}#>'{settlement,attempts}') a where ${inArray(sql`a->>'taskId'`, [...retiring])}) or
 ${inArray(sql`${inbox.accessTarget}#>>'{frozen,logOwnerTaskId}'`, [...retiring])})`,
      ),
    )
    .orderBy(work.id)
    .for("update", { noWait: true });
  for (const { i, d } of rows) {
    if (i.connectionKey === REQUEST_KEY) {
      const proof = requestSchema.safeParse(i.payload).data;
      if (
        proof &&
        proof.taskId === i.taskId &&
        proof.taskId === d.taskId &&
        ids.includes(proof.projectId) &&
        d.status === "pending"
      ) {
        await tx
          .update(work)
          .set({
            status: "settled",
            decision: "ignored",
            claimToken: null,
            claimUntil: null,
            dueAt: null,
            settledAt: sql`clock_timestamp()`,
          })
          .where(eq(work.id, d.id));
      }
      continue;
    }
    const m = machineReceiptSchema.safeParse(i.accessTarget.frozen).data;
    const payload = forgeCiPayloadSchema.safeParse(i.payload).data;
    if (!m || !payload?.settlement || payload.settlement.headStateId !== m.head) continue;
    if (m.transfer) {
      if (m.recipients.some((r) => r.disposition === "pending" || r.inputId)) continue;
      if (d.status !== "settled" || !d.decision) continue;
      delete m.transfer;
    }
    const removed = m.recipients.filter((r) => ids.includes(r.projectId));
    if (removed.some((r) => r.inputId)) continue;
    for (const r of removed) {
      if (r.disposition !== "pending") continue;
      if (r.mailboxId) {
        const [slot] = await tx
          .select()
          .from(mail)
          .where(
            and(eq(mail.id, r.mailboxId), eq(mail.taskId, r.taskId), eq(mail.deliveryId, d.id)),
          )
          .for("update", { noWait: true });
        if (!slot || slot.drainedAt) throw Error("Missing machine mailbox");
        await tx
          .update(mail)
          .set({
            drainedAt: sql`clock_timestamp()`,
            dueAt: null,
            claimUntil: null,
            claimToken: null,
          })
          .where(eq(mail.id, slot.id));
      }
      r.disposition = "stale";
    }
    const finished = !m.recipients.some((r) => r.disposition === "pending");
    if (d.status === "pending" && finished) await saveMachineReceipt(tx, i, d, m);
    // Keep an actual positive verdict when its task is scrubbed before siblings settle.
    if (!finished && removed.some((r) => r.disposition === "served"))
      await tx.update(work).set({ decision: "followup" }).where(eq(work.id, d.id));
    m.recipients = m.recipients.filter((r) => !ids.includes(r.projectId));
    if (!m.recipients.length && !(m.fingerprint !== undefined && surviving.has(m.head))) {
      await tx
        .update(inbox)
        .set({
          payload: {},
          accessTarget: {
            kind: i.accessTarget.kind,
            frozen: { mode: MACHINE_MODE, recipients: [] },
          },
          envelope: {
            provider: i.envelope.provider,
            type: i.eventType,
            actor: i.actor,
            subject: {},
            receivedAt: i.receivedAt.toISOString(),
          },
        })
        .where(eq(inbox.id, i.id));
      await tx.update(work).set({ candidates: [] }).where(eq(work.id, d.id));
      continue;
    }
    payload.settlement.attempts = payload.settlement.attempts.filter(
      (a) => !retiring.has(a.taskId),
    );
    if (m.logOwnerTaskId && retiring.has(m.logOwnerTaskId)) {
      m.logOwnerTaskId = null;
      delete payload.uploadRefs;
      delete payload.failureSummary;
      delete payload.failedJobs;
    }
    const next = { ...i, payload, accessTarget: { ...i.accessTarget, frozen: m } };
    const candidates = d.candidates.filter((c) => !ids.includes(c.projectId));
    await tx
      .update(inbox)
      .set({ payload, accessTarget: next.accessTarget })
      .where(eq(inbox.id, i.id));
    await tx
      .update(work)
      .set({ candidates, ...(!finished ? { dueAt: sql`clock_timestamp()` } : {}) })
      .where(eq(work.id, d.id));
  }
  for (const head of affected) {
    const projectIds = head.projectIds.filter((id) => !ids.includes(id));
    if (!projectIds.length && !surviving.has(head.id)) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Last project retires this locked aggregate.
      await tx.delete(heads).where(eq(heads.id, head.id));
    } else {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Invalidate any read covering the retired owners.
      await tx
        .update(heads)
        .set({
          projectIds,
          claimToken: null,
          claimUntil: null,
          dueAt:
            head.claimToken && !head.runtimeUnplaceableSince
              ? sql`greatest(coalesce(${heads.dueAt},clock_timestamp()),${heads.retryNotBefore})`
              : head.dueAt,
          pendingAttempts: head.pendingAttempts.filter((a) => !ids.includes(a.projectId)),
        })
        .where(eq(heads.id, head.id));
    }
  }
  await publish();
}
export async function machineSettled(tx: Tx, account: string, ids: string[]) {
  if (!ids.length) return true;
  const pending =
    await tx.execute(sql`select 1 from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
 where i.account_id=${account} and i.access_target#>>'{frozen,mode}'='pinned_machine' and (
 exists(select from pending_agent_inputs p join tasks t on t.id=p.task_id where p.integration_delivery_id=d.id and t.project_id in ${ids}) or
 exists(select from jsonb_array_elements(i.access_target#>'{frozen,recipients}') r where r->>'projectId' in ${ids})
 or (d.status<>'settled' and i.payload->>'projectId' in ${ids})) limit 1`);
  if (pending.rows.length) return false;
  // Strip the retiring attachment; only the already handed-off obligation can outlive it.
  await tx
    .update(inbox)
    .set({
      payload: {},
      envelope: sql`jsonb_set(${inbox.envelope},'{subject}','{}'::jsonb)`,
      accessTarget: sql`jsonb_build_object('kind',${inbox.accessTarget}->'kind','frozen',jsonb_build_object(
      'completion',${inbox.accessTarget}#>'{frozen,completion}',
      'machine',jsonb_strip_nulls(jsonb_build_object('ciHint',${inbox.accessTarget}#>'{frozen,machine,ciHint}',
      'terminalPipelineId',${inbox.accessTarget}#>'{frozen,machine,terminalPipelineId}'))))`,
    })
    .where(
      and(
        eq(inbox.accountId, account),
        eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
        inArray(sql`${inbox.accessTarget}#>>'{frozen,target,projectId}'`, ids),
        sql`${inbox.accessTarget}#>>'{frozen,completion,kind}'='handed_off' and exists(select from forge_ci_head_states h where h.account_id=${account} and h.id::text=${inbox.accessTarget}#>>'{frozen,machine,ciHint,head}')`,
      ),
    );
  await tx
    .delete(inbox)
    .where(
      and(
        eq(inbox.accountId, account),
        eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
        inArray(sql`${inbox.accessTarget}#>>'{frozen,target,projectId}'`, ids),
      ),
    );
  return true;
}
