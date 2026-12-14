// Reconcile durable runtime metadata independently of the directory listing: a
// retained exit need not have any files left on disk.
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  forkSpawnAttempts,
  sessionExports,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { defineDispatchPolicy, type RuntimeDispatchFence } from "@/server/runtime/dispatch-policy";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import {
  listRetainedMetadataCommand,
  reconcileRetainedMetadataCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  retainedEntrySchema,
  retainedPageSchema,
  type RetainedEntry,
} from "@/server/runtime/protocol";
import {
  schedulerAdmissionFromWitness,
  type SchedulerAdmissionHooks,
} from "@/server/scheduler/admission";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { schedulerAdmissionSchema } from "@/server/scheduler/admission-context";

type Scope = "agent" | "workspace" | "locator";
export interface Candidate {
  entry: RetainedEntry;
  scope: Scope;
}
async function classify(
  db: AppDbOrTx,
  runtimeId: string,
  entries: RetainedEntry[],
): Promise<Candidate[]> {
  if (!entries.length) return [];
  const ids = [...new Set(entries.map((e) => Number(e.agentId)))];
  const owners = await db
    .select({
      id: agents.id,
      task: agents.taskId,
      runtime: agents.runtimeId,
      path: agents.worktreePath,
      state: agents.state,
      pid: agents.pid,
      spawn: agents.runtimeSpawnAcceptedIncarnationId,
      retry: agents.retryNotBefore,
      recycle: agents.validatorRecycleToken,
      freeze: agents.goalAcceptanceFreezeToken,
    })
    .from(agents)
    .where(inArray(agents.id, ids));
  const owner = new Map(owners.map((o) => [o.id, o]));
  const pending = await db
    .selectDistinct({ id: sessionExports.agentId })
    .from(sessionExports)
    .where(and(inArray(sessionExports.agentId, ids), eq(sessionExports.state, "pending")));
  const held = new Set(pending.map((p) => String(p.id)));
  const paths = entries.flatMap((e) => (e.kind === "workspace" ? [e.path] : []));
  const pathRefs = paths.length
    ? await db
        .selectDistinct({ path: agents.worktreePath })
        .from(agents)
        .where(and(eq(agents.runtimeId, runtimeId), inArray(agents.worktreePath, paths)))
    : [];
  const knownPaths = new Set(pathRefs.map((row) => row.path));
  // Capture demand may need the source cwd before the child has a spawn effect.
  const captures = await db
    .selectDistinct({ source: forkSpawnAttempts.sourceAgentId, child: forkSpawnAttempts.agentId })
    .from(forkSpawnAttempts)
    .where(
      and(
        eq(forkSpawnAttempts.runtimeId, runtimeId),
        inArray(forkSpawnAttempts.state, ["waiting_slot", "dispatching", "reissue_pending"]),
        or(inArray(forkSpawnAttempts.sourceAgentId, ids), inArray(forkSpawnAttempts.agentId, ids)),
      ),
    );
  for (const c of captures) {
    held.add(String(c.source));
    held.add(String(c.child));
  }
  const keys = ids.map(String);
  const demands = await db
    .selectDistinct({ target: taskEffects.target, agent: taskEffects.agentId })
    .from(taskEffects)
    .where(
      and(
        or(inArray(taskEffects.target, keys), inArray(taskEffects.agentId, keys)),
        // A terminal failed launch or cancelled idle stop is not future demand.
        // Keep unresolved cleanup receipts, including ones awaiting manual repair.
        or(
          inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
          and(
            eq(taskEffects.state, "dead"),
            or(
              inArray(taskEffects.effectKind, ["worktree_cleanup", "agent_session_purge"]),
              and(
                eq(taskEffects.effectKind, "runtime_stop"),
                sql`${taskEffects.payload}->'workspaceRetention'->>'worktreePath' IS NOT NULL`,
              ),
            ),
          ),
        ),
        inArray(taskEffects.effectKind, [
          "agent_spawn_request",
          "runtime_spawn",
          "runtime_wake",
          "runtime_stop",
          "worktree_cleanup",
          "agent_session_purge",
        ]),
      ),
    );
  for (const d of demands) {
    held.add(d.target);
    if (d.agent) held.add(d.agent);
  }
  const taskIds = [...new Set(owners.map((o) => o.task))];
  const continuations = taskIds.length
    ? await db
        .selectDistinct({ task: taskEffects.taskId })
        .from(taskEffects)
        .innerJoin(
          taskStates,
          and(
            eq(taskStates.taskId, taskEffects.taskId),
            eq(taskStates.cycle, taskEffects.originCycle),
          ),
        )
        .where(
          and(
            inArray(taskEffects.taskId, taskIds),
            ne(taskEffects.state, "succeeded"),
            or(
              eq(taskEffects.effectKind, "conversation_branch_rollover"),
              and(
                eq(taskEffects.effectKind, "db_repair"),
                or(
                  ne(taskEffects.state, "dead"),
                  sql`${taskEffects.payload}->>'repairKey' = 'terminal_teardown_backfill:' || ${taskEffects.taskId}`,
                ),
              ),
            ),
          ),
        )
    : [];
  const heldTasks = new Set(continuations.map((c) => c.task));
  const result: Candidate[] = [];
  for (const entry of entries) {
    if (held.has(entry.agentId)) continue;
    const o = owner.get(Number(entry.agentId));
    if (entry.kind === "sessionLocator") {
      if (!o) result.push({ entry, scope: "locator" });
      continue;
    }
    if (knownPaths.has(entry.path)) continue;
    const suffix = workspaceSuffix(entry.path, entry.agentId);
    if (!suffix) throw new Error("malformed retained workspace path");
    if (!o) {
      result.push({ entry, scope: "agent" });
      continue;
    }
    if (
      o.runtime !== runtimeId ||
      heldTasks.has(o.task) ||
      o.pid !== null ||
      (o.state !== "unknown" && o.state !== "errored") ||
      o.spawn ||
      o.retry ||
      o.recycle ||
      o.freeze
    )
      continue;
    // The pinned root can have another display name after a runtime move. Only
    // authorize a different well-formed relative workspace, or an empty ref.
    if (
      o.path &&
      (!workspaceSuffix(o.path, entry.agentId) || workspaceSuffix(o.path, entry.agentId) === suffix)
    )
      continue;
    result.push({ entry, scope: "workspace" });
  }
  return result;
}
function workspaceSuffix(path: string, id: string): string | undefined {
  if (
    !path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((c) => c === "." || c === "..")
  )
    return;
  const parts = path.split("/");
  const [root, bucket, leaf] = parts.slice(-3);
  if (
    (root === "agents" && bucket === id && leaf === "scratch") ||
    (root === "worktrees" && bucket && leaf === id)
  )
    return parts.slice(-3).join("/");
  return undefined;
}
async function fenced(
  db: AppDb,
  runtimeId: string,
  c: Candidate,
  admission?: SchedulerAdmissionHooks,
  dispatch?: () => void,
  authority?: SessionAuthority,
) {
  await db.transaction(async (tx) => {
    await authority?.assertHeld(tx);
    const id = Number(c.entry.agentId);
    const [row] = await tx.select({ task: agents.taskId }).from(agents).where(eq(agents.id, id));
    if (row) {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.task))
        .for(TASK_ROW_LOCK);
      await tx
        .select({ id: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, row.task))
        .for("update");
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, id)).for("update");
    }
    const [fresh] = await classify(tx, runtimeId, [c.entry]);
    if (fresh?.scope !== c.scope)
      throw new Error("retained workspace owner changed before dispatch");
    await admission?.beforeCommit?.(tx);
    dispatch?.();
  });
}
const policy = defineDispatchPolicy(
  "retained-metadata-sweep",
  z.object({
    runtimeId: z.string(),
    entry: retainedEntrySchema,
    scope: z.enum(["workspace", "agent", "locator"]),
    admission: schedulerAdmissionSchema.optional(),
  }),
  async (ctx, { runtimeId, entry, scope, admission }, dispatch) => {
    if (ctx.authority.runtimeId !== runtimeId)
      throw new Error("retention runtime authority changed");
    await fenced(
      ctx.db,
      runtimeId,
      { entry, scope },
      admission ? schedulerAdmissionFromWitness(ctx.db, admission) : undefined,
      dispatch,
      ctx.authority,
    );
  },
);

export async function listRetainedCandidates(
  db: AppDb,
  runtimeId: string,
  opts: { authority?: SessionAuthority; admission?: SchedulerAdmissionHooks },
  listFence: RuntimeDispatchFence | undefined,
  cap: number,
  pageCap: number,
) {
  const candidates: Candidate[] = [];
  // Every retirable entry in the complete inventory, held or not, so the sweep
  // can report the backlog its cap leaves behind.
  let eligible = 0;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= pageCap) throw new Error("retained metadata inventory exceeded page limit");
    const ack = await sendRuntimeCommand(
      runtimeId,
      listRetainedMetadataCommand(cursor),
      undefined,
      opts.authority,
      undefined,
      undefined,
      listFence,
    );
    const { entries, nextCursor } = retainedPageSchema.parse(ack.result);
    for (const c of await classify(db, runtimeId, entries)) {
      eligible++;
      if (candidates.length < cap) candidates.push(c);
    }
    if (nextCursor === null) break;
    if (!entries.length || seen.has(nextCursor))
      throw new Error("retained metadata cursor made no progress");
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return { candidates, eligible };
}

export async function reconcileRetainedCandidates(
  db: AppDb,
  runtimeId: string,
  opts: { authority?: SessionAuthority; admission?: SchedulerAdmissionHooks },
  candidates: Candidate[],
) {
  let retired = 0;
  for (const c of candidates) {
    const args = { runtimeId, ...c, admission: opts.admission?.witness };
    try {
      await sendRuntimeCommand(
        runtimeId,
        reconcileRetainedMetadataCommand(c.entry, c.scope),
        undefined,
        opts.authority,
        undefined,
        undefined,
        Object.assign(
          (dispatch: () => void) =>
            fenced(db, runtimeId, c, opts.admission, dispatch, opts.authority),
          { policy: policy.descriptor(args) },
        ),
      );
      retired++;
    } catch (error) {
      if (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
        throw error;
      console.warn(
        `[worktree-sweep] runtime ${runtimeId}: retained ${c.entry.kind} ${c.entry.revision} not retired`,
        error,
      );
    }
  }
  return retired;
}
