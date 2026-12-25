import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, runtimes } from "@/server/db/schema";
import { listAgentIdsCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import { runtimeAgentIdSweepCursor } from "@/server/runtime/connection";
import { listAgentIdsResultSchema } from "@/server/runtime/protocol";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
import {
  schedulerDispatchPolicy,
  withSchedulerAdmission,
  type SchedulerAdmissionHooks,
} from "@/server/scheduler/admission";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { requestAgentDataRemoval } from "./agent-data-removal";
import { pruneRuntimeBranches } from "./branch-prune";
import { cleanRetiredRuntimeWorkspaces } from "./workspace-clean";

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  console.warn(
    `[agent-data-removal-sweep] ${name}=${raw} is not a positive integer — falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/** Deadline offset after each runtime worktree discovery pass. */
const WORKTREE_SWEEP_INTERVAL_MS = envInt("WORKTREE_SWEEP_INTERVAL_MS", 6 * 60 * 60 * 1000);

const LIST_AGENT_IDS_ACK_TIMEOUT_MS = 30_000;

export async function sweepRuntimeAgentData(
  db: AppDb,
  opts: {
    authority: SessionAuthority;
    admission: SchedulerAdmissionHooks;
    observedDueAt: Date | null;
    now: () => Promise<Date>;
  },
): Promise<boolean> {
  const { authority, admission } = opts;
  const { runtimeId } = authority;
  const cursor = runtimeAgentIdSweepCursor(authority);
  const after = cursor?.after ?? null;
  const dispatchFence = admission.witness
    ? schedulerDispatchPolicy.fence({ db, authority }, admission.witness)
    : undefined;
  let page: ReturnType<typeof listAgentIdsResultSchema.parse> | undefined;
  try {
    const ack = await sendRuntimeCommand(
      runtimeId,
      listAgentIdsCommand(after),
      LIST_AGENT_IDS_ACK_TIMEOUT_MS,
      authority,
      undefined,
      undefined,
      dispatchFence,
    );
    const result = listAgentIdsResultSchema.parse(ack.result);
    if (
      result.ids.some((id) => after !== null && id <= after) ||
      (result.next !== null && result.next !== result.ids.at(-1))
    ) {
      throw new Error("Runtime returned a non-advancing agent ID page");
    }
    page = result;
  } catch (error) {
    if (error instanceof WakeupLeaseLostError) throw error;
    warn(runtimeId, "agent ID listing failed", error instanceof Error ? error : String(error));
  }
  const writer = withSchedulerAdmission(db, admission);
  if (page?.ids.length) {
    const ids = page.ids;
    await writer.transaction(async (tx) => {
      const { rows } = await tx.execute<{ id: number }>(sql`
        SELECT candidate.id
        FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) item(value)
        CROSS JOIN LATERAL (SELECT item.value::integer AS id) candidate
        WHERE (SELECT 1 FROM ${agents} WHERE ${agents.id} = candidate.id LIMIT 1) IS NULL
      `);
      await requestAgentDataRemoval(
        tx,
        rows.map(({ id }) => ({ agentId: id, runtimeId, scope: "agent" })),
      );
    });
  }
  if (page && page.next !== null && cursor) {
    cursor.after = page.next;
    return true;
  }
  await cleanRetiredRuntimeWorkspaces(db, runtimeId, {
    authority,
    admission,
    now: await opts.now(),
  });
  try {
    await pruneRuntimeBranches(db, runtimeId, { authority, dispatchFence });
  } catch (error) {
    if (
      !(error instanceof CommandAckTimeoutError) &&
      (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
    )
      throw error;
    warn(runtimeId, "branch pruning failed", error instanceof Error ? error : String(error));
  }
  if (cursor) cursor.after = null;
  const finishedAt = await opts.now();
  await writer.transaction(async (tx) => {
    await tx
      .update(runtimes)
      .set({ worktreeSweepDueAt: new Date(finishedAt.getTime() + WORKTREE_SWEEP_INTERVAL_MS) })
      .where(
        and(
          eq(runtimes.id, runtimeId),
          sql`${runtimes.worktreeSweepDueAt} IS NOT DISTINCT FROM ${opts.observedDueAt?.toISOString() ?? null}::timestamptz`,
        ),
      );
  });
  return false;
}

function warn(runtimeId: string, operation: string, error: Error | string) {
  console.warn("[agent-data-removal-sweep]", {
    runtimeId,
    operation,
    error: sanitizeEffectDiagnostic(error),
  });
}
