import { isDeepStrictEqual } from "node:util";
import { tryLockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import { HardDeleteCleanupPending } from "./hard-delete";
import { survivingForgeMutations } from "@/server/integrations/routing/mutations";
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  projects,
  tasks,
  projectGitRemotes as remotes,
  integrationSubjects as subjects,
  integrationInbox as inbox,
  integrationInboxDeliveries as deliveries,
  taskInputMailbox as mail,
  pendingAgentInputs as inputs,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { forgeMailScope, forgeStartScope } from "@/server/git/remote-settings";
import { adoptDeletionHooks } from "@/server/git/remote-hook-cleanup";
import { cancelDestinationRoutes } from "@/server/git/remote-hook-delivery";
import { expireRoutingDelivery } from "@/server/integrations/routing/settlement";
import { retireParkedInput } from "@/server/integrations/routing/owed-input";
import { refuseMailboxDelivery } from "@/server/integrations/routing/mailbox";
import { pendingRepositoryPushSql } from "./retention/task-retention-gate";
import { retireUnsent, transportGuard } from "./input-transport";
import { failForgeAssignment } from "./pending-input-outbox";
import {
  EXECUTION_REPO_INVALIDATED,
  ensureExecutionInvalidationTeardown,
  readInvalidatedSessionOwner,
} from "./agent-execution-repo";
import { hasPossibleWorkspace } from "./worktree-cleanup";
import type { Claim } from "./remote-deletion";

async function linkedOwners(tx: Tx, ids: string[]) {
  if (!ids.length) return [];
  // Execution ownership is independent of the host task's pin and terminal phase.
  const scope = or(
    and(inArray(tasks.projectId, ids), eq(agents.errorType, EXECUTION_REPO_INVALIDATED)),
    and(
      notInArray(tasks.projectId, ids),
      sql`(${inArray(agents.executionProjectId, ids)} or ${inArray(sql`${agents.executionRepo}->>'projectId'`, ids)})`,
    ),
  );
  const candidates = await tx
    .select({ taskId: tasks.id })
    .from(tasks)
    .innerJoin(agents, eq(tasks.id, agents.taskId))
    .where(scope)
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { of: tasks, noWait: true });
  if (!candidates.length) return [];
  const rows = await tx
    .select({ agent: agents })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(scope)
    .orderBy(agents.id)
    .for("no key update", { of: agents, noWait: true });
  const pending = [];
  for (const { agent } of rows) {
    if (agent.executionRepo?.kind === "scratch") continue;
    if (agent.workspaceCleanClaimId || agent.processUnconfirmedAt) {
      pending.push(agent);
      continue;
    }
    if (!hasPossibleWorkspace(agent)) continue;
    if (!(await readInvalidatedSessionOwner(tx, agent))?.settled) pending.push(agent);
  }
  return pending;
}

export async function driveLinkedCleanup(
  db: AppDb,
  linked: Awaited<ReturnType<typeof linkedOwners>>,
  check: (tx: Tx) => Promise<void>,
  claim: Claim,
) {
  for (const agent of linked) {
    if (agent.workspaceCleanClaimId) continue;
    // The stop effect owns the captured execution after admission, never the task's other agents.
    await ensureExecutionInvalidationTeardown(
      db,
      agent,
      undefined,
      async (tx) => {
        await check(tx);
        // Recheck the frozen workspace on both sides of the agent mutation.
        // The second read is under the mutation's row lock.
        const [current] = await tx
          .select({
            taskId: agents.taskId,
            executionRepo: agents.executionRepo,
            executionProjectId: agents.executionProjectId,
            path: agents.worktreePath,
            claim: agents.workspaceCleanClaimId,
            cleanedAt: agents.workspaceCleanedAt,
          })
          .from(agents)
          .where(eq(agents.id, agent.id));
        if (
          !current ||
          current.taskId !== agent.taskId ||
          current.claim ||
          current.path !== agent.worktreePath ||
          current.executionProjectId !== agent.executionProjectId ||
          !isDeepStrictEqual(current.executionRepo, agent.executionRepo) ||
          current.cleanedAt?.getTime() !== agent.workspaceCleanedAt?.getTime()
        )
          throw new HardDeleteCleanupPending();
      },
      { requestId: claim.requestId, token: claim.token },
    );
  }
}

function stagedMutation(ref: { accountId: string; projectId: string; remoteId?: string }) {
  const key = JSON.stringify({ projectId: ref.projectId, remoteId: ref.remoteId });
  const owned = (content: ReturnType<typeof sql>) => sql`(
    ${content}#>'{stagedAccessTarget,frozen,authority,anchor}' @> ${key}::jsonb or
    (${content}->'stagingAuthority' ? 'remoteId' and ${content}->'stagingAuthority' @> ${key}::jsonb))`;
  return sql`account_id=${ref.accountId} and provider in ('github','gitlab') and task_id is null and canonical_delivery_id is null and
   (${owned(sql`winning_content`)} or exists(select from jsonb_array_elements(winning_content->'otherForgeMutations') candidate
     where ${owned(sql`(candidate->'winningContent')`)}))`;
}
export async function hasStagedMutation(
  tx: Tx,
  ref: { accountId: string; projectId: string; remoteId: string },
) {
  const result = await tx.execute(
    sql`select 1 from integration_subjects where ${stagedMutation(ref)} limit 1`,
  );
  return result.rows.length > 0;
}

async function cancelIntake(tx: Tx, claim: Claim) {
  const { target } = claim;
  const project = target.kind === "project" ? target.projectId : null;
  if (project) {
    await cancelDestinationRoutes(tx, target.accountId, project);
    const pending = await tx
      .select()
      .from(subjects)
      .where(stagedMutation({ accountId: target.accountId, projectId: project }))
      .orderBy(subjects.provider, subjects.connectionKey, subjects.subjectKey)
      .for("update", { noWait: true });
    for (const slot of pending) {
      const key = and(
        eq(subjects.accountId, target.accountId),
        eq(subjects.provider, slot.provider),
        eq(subjects.connectionKey, slot.connectionKey),
        eq(subjects.subjectKey, slot.subjectKey),
      );
      const surviving = survivingForgeMutations(slot, project);
      if (surviving === undefined) continue;
      if (surviving === null) await tx.delete(subjects).where(key);
      else
        await tx
          .update(subjects)
          .set({ ...surviving, updatedAt: sql`clock_timestamp()` })
          .where(key);
    }
  }
  const rows = await tx
    .select({ delivery: deliveries })
    .from(deliveries)
    .innerJoin(inbox, eq(inbox.id, deliveries.inboxId))
    .where(
      and(
        eq(deliveries.accountId, target.accountId),
        inArray(inbox.provider, ["github", "gitlab"]),
        inArray(deliveries.status, ["pending", "held", "awaiting_identity"]),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'='remote_ingress'`,
        project
          ? sql`(${inbox.accessTarget}#>>'{frozen,authority,anchor,projectId}'=${project} or
 coalesce(${deliveries.destinationProjectId},${inbox.accessTarget}#>>'{frozen,routing,owner,projectId}',${inbox.accessTarget}#>>'{frozen,routing,createProjectId}')=${project})`
          : undefined,
      ),
    )
    .orderBy(deliveries.id)
    .for("update", { of: deliveries, noWait: true });
  for (const { delivery } of rows)
    await expireRoutingDelivery(tx, delivery, sql`clock_timestamp()`, "deletion_cancelled");
}

async function cancelPending(
  tx: Tx,
  id: string,
  taskId: string,
  deliveryId: string,
  slot?: string,
) {
  const [row] = await tx
    .select()
    .from(inputs)
    .where(and(eq(inputs.id, id), eq(inputs.taskId, taskId)))
    .for("update", { noWait: true });
  if (!row) return false;
  const guard = transportGuard(row);
  if (
    !guard ||
    guard.deliveryId !== deliveryId ||
    (slot
      ? guard.kind !== "integration_input" || !guard.staged || guard.slotId !== slot || guard.prior
      : guard.kind !== "forge_assignment")
  )
    return true;
  if (guard.attempt || row.dispatchClaimedAt) {
    const a = guard.attempt;
    if (
      a?.phase !== "pre_frame" ||
      a.pendingId !== id ||
      a.taskId !== taskId ||
      a.attemptId !== row.deliveryAttemptId ||
      a.incarnation !== row.sentSpawnIncarnationId ||
      a.agentId !== row.targetAgentId
    )
      return true;
    const expired = await tx.execute(
      sql`select 1 where ${a.deadline}::timestamptz<=clock_timestamp()`,
    );
    if (!expired.rows.length) return true;
  }
  await retireUnsent(tx, row);
  return true;
}

async function cancelInputs(tx: Tx, ids: string[]) {
  const refs = await tx
    .select({ id: remotes.id, accountId: remotes.accountId, projectId: remotes.projectId })
    .from(remotes)
    .where(inArray(remotes.projectId, ids))
    .orderBy(remotes.id);
  // Coverage is already held, so never wait behind a Canvas owner. Acquire
  // the complete sorted set before any task lock, even across attachments.
  const canvas = new Set<string>();
  for (const ref of refs) {
    const starts = await tx.execute<{ id: string }>(sql`select t.id ${forgeStartScope(ref)}`);
    for (const row of starts.rows) canvas.add(row.id);
  }
  if (!(await tryLockCanvasTasksInTransaction(tx, [...canvas])))
    throw new HardDeleteCleanupPending();
  for (const ref of refs) {
    const mailScope = forgeMailScope(ref),
      startScope = forgeStartScope(ref);
    const affected = await tx.execute<{ id: string }>(
      sql`select t.id ${mailScope} union select t.id ${startScope}`,
    );
    if (!affected.rows.length) continue;
    const owners = await tx
      .select()
      .from(tasks)
      .where(
        inArray(
          tasks.id,
          affected.rows.map((r) => r.id),
        ),
      )
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK, { noWait: true });
    const starts = await tx.execute<{ id: string }>(sql`select t.id ${startScope}`);
    for (const task of owners) {
      if (!starts.rows.some((r) => r.id === task.id)) continue;
      if (!canvas.has(task.id)) throw new HardDeleteCleanupPending();
      const provenance = task.integrationProvenance;
      if (!provenance?.forgeStart) continue;
      if (task.autoStartRequestedAt) {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Retire only the locked internal routed demand.
        await tx.update(tasks).set({ autoStartRequestedAt: null }).where(eq(tasks.id, task.id));
      }
      const a = provenance.forgeAssignment;
      if (!a || a.refused || task.initialAssignmentHandedOffAt) continue;
      if (await cancelPending(tx, a.pendingId, task.id, provenance.forgeStart.deliveryId)) continue;
      const [other] = await tx
        .select({ id: inputs.id })
        .from(inputs)
        .where(eq(inputs.notificationId, a.notificationId))
        .limit(1);
      if (other) continue;
      await failForgeAssignment(tx, task.id, a.pendingId, async (writer, { task: live }) => {
        if (
          live.initialAssignmentHandedOffAt ||
          live.integrationProvenance?.forgeAssignment?.pendingId !== a.pendingId
        )
          return false;
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Part of the terminal writer precondition, fencing rowless replay.
        await writer
          .update(tasks)
          .set({
            integrationProvenance: { ...provenance, forgeAssignment: { ...a, refused: true } },
          })
          .where(eq(tasks.id, task.id));
        return true;
      });
    }
    const slots = await tx.execute<{ id: string; pending: string | null }>(
      sql`select m.id,p.id pending ${mailScope} and m.presentation->'obligation' is not null and (m.claim_until>clock_timestamp()) is not true order by m.sequence for update of m nowait`,
    );
    for (const slot of slots.rows) {
      const [entry] = await tx.select().from(mail).where(eq(mail.id, slot.id));
      if (!entry || !owners.some((t) => t.id === entry.taskId)) continue;
      if (slot.pending) {
        await cancelPending(tx, slot.pending, entry.taskId, entry.deliveryId, entry.id);
      } else if (!entry.drainedAt) {
        await refuseMailboxDelivery(tx, entry, "deletion_cancelled");
        await retireParkedInput(tx, entry.deliveryId, entry.taskId);
      }
    }
  }
}

export async function claimRepositoryWork(tx: Tx, claim: Claim) {
  const ids = await projectsForDeletion(tx, claim);
  if (claim.target.kind === "project") {
    const { preserveRetiredOriginals } = await import("../integrations/routing/mutation-origin");
    await preserveRetiredOriginals(tx, claim.target.accountId, claim.target.projectId);
  }
  await cancelInputs(tx, ids);
  const { drainMachine } = await import("../integrations/forge/machine-deletion");
  await drainMachine(tx, claim.target.accountId, ids);
  await cancelIntake(tx, claim);
  return linkedOwners(tx, ids);
}

export async function repositoryWorkSettled(tx: Tx, { target }: Claim) {
  const ids = await projectsForDeletion(tx, { target });
  if ((await linkedOwners(tx, ids)).length) return false;
  if (
    target.kind === "project" &&
    (
      await tx
        .select({ key: subjects.subjectKey })
        .from(subjects)
        .where(stagedMutation(target))
        .limit(1)
    ).length
  )
    return false;
  if (ids.length) {
    const pending = await tx.execute(sql`
    select id from git_push_requests where (project_id in ${ids} or task_id in (select id from tasks where project_id in ${ids}))
    and ${pendingRepositoryPushSql} limit 1 for update of git_push_requests nowait`);
    if (pending.rows.length) return false;
    const effects =
      await tx.execute(sql`select e.id from task_effects e join tasks t on t.id=e.task_id
   where t.project_id in ${ids} and e.effect_kind in ('git_push','result_publish','goal_reached_publish','pr_close','result_member_merge','provider_merge_reconcile','base_branch_provision')
   and e.state in ('pending','ambiguous','leased') limit 1 for update of e nowait`);
    if (effects.rows.length) return false;
  }
  const unsupported =
    await tx.execute(sql`select d.id from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id
  where d.account_id=${target.accountId} and i.provider in ('github','gitlab') and d.status<>'settled'
  and ${target.kind === "account" ? sql`true` : sql`(coalesce(d.destination_project_id,i.access_target#>>'{frozen,routing,owner,projectId}',d.create_project_id)=${target.projectId} or i.access_target#>>'{frozen,authority,anchor,projectId}'=${target.projectId})`} limit 1`);
  if (unsupported.rows.length) return false;
  const { machineSettled } = await import("../integrations/forge/machine-deletion");
  if (!(await machineSettled(tx, target.accountId, ids))) return false;
  if (target.kind === "project") {
    await tx.execute(
      sql`update forge_identity_prompts set coordinates=jsonb_build_object('retired',coordinates#>>'{authority,provider}','expiresAt',coordinates#>>'{prompt,expiresAt}'),outbox_op_id=null where state='sent' and account_id=${target.accountId} and coordinates->'prompt' is not null and ${target.projectId} in (coordinates#>>'{authority,anchor,projectId}',coordinates#>>'{sourceAuthority,anchor,projectId}')`,
    );
  }
  return true;
}

async function projectsForDeletion(tx: Tx, { target }: Pick<Claim, "target">) {
  return target.kind === "project"
    ? [target.projectId]
    : (
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.accountId, target.accountId))
      ).map((p) => p.id);
}
export async function adoptRepositoryHooks(tx: Tx, claim: Claim) {
  await adoptDeletionHooks(tx, {
    ...claim.target,
    requestId: claim.requestId,
    deletionClaim: claim.token,
  });
}
