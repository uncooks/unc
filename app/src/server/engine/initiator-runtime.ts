// The initiator's runtime for a loop with `runtimeRouting = 'initiator'`:
// the task creator's dedicated runtime that can run every workflow role.
// Materialization pins the task to it; placement reconciliation pins tasks that
// were queued before one existed.
import { and, asc, eq, sql } from "drizzle-orm";
import { runtimes, workflows } from "@/server/db/schema";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";
import type { tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { lockRuntimeEligibilityForTask, type TaskOwnership } from "@/server/engine/runtime-pinning";
import { runtimeAsleepSql, runtimePlaceableSql } from "@/server/runtime/presence";
import {
  buildAvailableAdapterMap,
  isAgentConfigAvailable,
} from "@/server/runtime/signals/handshake";
import {
  applyWorkflowRoleOverrides,
  loadWorkflowRoles,
  type RoleDispatchConfig,
} from "@/server/engine/runtime-dispatchability";

type RuntimeRow = typeof runtimes.$inferSelect;

/** Role configs a runtime's adapter catalog does not offer. */
export function incompatibleRoleConfigs(
  availableAdapters: readonly RuntimeAdapterEntry[],
  roleConfigs: readonly RoleDispatchConfig[],
): RoleDispatchConfig[] {
  const available = buildAvailableAdapterMap([availableAdapters]);
  return roleConfigs.filter((role) => !isAgentConfigAvailable(role.config, available));
}

/**
 * Override-applied role configs of a task's workflow; `null` when it has none.
 * `lock` share-locks the workflow and role rows until commit.
 */
export async function resolveTaskRoleConfigs(
  db: AppDbOrTx,
  task: Pick<
    typeof tasks.$inferSelect,
    "workflowId" | "workerAgentOverrides" | "coordinatorAgentOverride"
  >,
  options: { lock?: boolean } = {},
): Promise<readonly RoleDispatchConfig[] | null> {
  if (task.workflowId === null) return null;
  const query = db.select().from(workflows).where(eq(workflows.id, task.workflowId)).limit(1);
  const [workflow] = options.lock ? await query.for("share") : await query;
  if (!workflow) return null;
  return applyWorkflowRoleOverrides(
    await loadWorkflowRoles(db, workflow, options),
    workflow,
    task.workerAgentOverrides,
    task.coordinatorAgentOverride,
  );
}

/**
 * The initiator's placeable dedicated runtime that offers every role config.
 *
 * Candidates are assigned to `userId` in the task account and placeable
 * (connected, idle or queued). Connected runtimes come
 * before asleep ones, then `runtimes.id`, so an asleep runtime is chosen only
 * when none of the initiator's compatible runtimes is connected.
 *
 * With `lockFor`, each candidate's eligibility for that task owner is share-locked
 * in order and the first that holds is returned, so the pin commits under the
 * same assignment the selection read.
 */
export async function selectInitiatorRuntime(
  db: AppDbOrTx,
  opts: {
    accountId: string;
    userId: string | null;
    roleConfigs: readonly RoleDispatchConfig[];
    now?: Date;
    lockFor?: TaskOwnership;
  },
): Promise<RuntimeRow | null> {
  if (opts.userId === null) return null;
  const rows = await db
    .select()
    .from(runtimes)
    .where(
      and(
        eq(runtimes.accountId, opts.accountId),
        eq(runtimes.assigneeUserId, opts.userId),
        runtimePlaceableSql(opts.now),
      ),
    )
    .orderBy(sql`CASE WHEN ${runtimeAsleepSql()} THEN 1 ELSE 0 END`, asc(runtimes.id));
  for (const runtime of rows) {
    if (incompatibleRoleConfigs(runtime.availableAdapters, opts.roleConfigs).length > 0) continue;
    if (opts.lockFor && !(await lockRuntimeEligibilityForTask(db, runtime.id, opts.lockFor)))
      continue;
    return runtime;
  }
  return null;
}
