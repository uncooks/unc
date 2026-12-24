import type { AppDb } from "@/server/db/client";
import { readyRuntimeSessions } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { sendAgentDataRemovals } from "./agent-data-removal-dispatch";
import { settleAgentDataRemoval } from "./agent-data-removal-settlement";
import { and, eq, inArray, isNotNull, type SQL } from "drizzle-orm";
import { agents, projects, runtimes, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { requestAgentDataRemoval } from "./agent-data-removal";

/** The caller owns task deletion authority or the committed account fence. */
export async function queueDeletedAgentData(
  tx: Tx,
  scope: { taskIds: readonly string[] } | { projectId: string } | { accountId: string },
): Promise<void> {
  const ownsTask: SQL =
    "taskIds" in scope
      ? inArray(tasks.id, scope.taskIds)
      : "projectId" in scope
        ? eq(tasks.projectId, scope.projectId)
        : inArray(
            tasks.projectId,
            tx
              .select({ id: projects.id })
              .from(projects)
              .where(eq(projects.accountId, scope.accountId)),
          );
  const owners = await tx
    .select({ agentId: agents.id, runtimeId: agents.runtimeId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(and(ownsTask, isNotNull(agents.runtimeId)))
    .orderBy(agents.id)
    .for("no key update", { of: agents, noWait: true });
  const requests = owners.flatMap(({ agentId, runtimeId }) =>
    runtimeId === null ? [] : [{ agentId, runtimeId, scope: "agent" as const }],
  );
  if (!requests.length) return;
  // The removal FK needs KEY SHARE. Capacity uses NO KEY UPDATE; a
  // concurrent runtime deletion instead makes this deletion retry.
  await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(inArray(runtimes.id, [...new Set(requests.map(({ runtimeId }) => runtimeId))]))
    .orderBy(runtimes.id)
    .for("key share", { noWait: true });
  await requestAgentDataRemoval(tx, requests);
}

const FINAL_REMOVAL_BUDGET_MS = 5_000;
const FINAL_REMOVAL_WIDTH = 8;

/** Give every connected runtime its own share of the same absolute cutoff. */
export async function sendFinalAccountRemovals(db: AppDb, accountId: string): Promise<void> {
  const deadline = Date.now() + FINAL_REMOVAL_BUDGET_MS;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutoff = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve();
    }, FINAL_REMOVAL_BUDGET_MS);
  });
  const flush = async () => {
    const owned = await db
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(eq(runtimes.accountId, accountId));
    if (Date.now() >= deadline) return;
    const ids = new Set(owned.map(({ id }) => id));
    await Promise.allSettled(
      readyRuntimeSessions()
        .filter(({ runtimeId }) => ids.has(runtimeId))
        .map(async (session) => {
          const [claim] = await claimDueWakeups(db, {
            lane: "service",
            localSessions: [session],
            limit: 1,
            signal: stop.signal,
          });
          if (!claim) return;
          const { runtimeId, leaseToken, claimedConnectionId, claimedConnectionSeq } = claim;
          try {
            if (Date.now() >= deadline) return;
            const pass = {
              db,
              runtimeId,
              authority: sessionAuthority(runtimeId, claimedConnectionId, claimedConnectionSeq),
              leaseToken,
            };
            // The sender also enforces this cutoff at the socket write.
            await Promise.race([
              sendAgentDataRemovals(
                pass,
                (row, result) => settleAgentDataRemoval(db, row, result),
                {
                  deadline,
                  width: FINAL_REMOVAL_WIDTH,
                  order: "checkout-first",
                },
              ),
              cutoff,
            ]);
          } finally {
            await completeWakeup(db, runtimeId, leaseToken, {
              lane: "service",
              nextDueAt: null,
              failed: false,
              interrupted: true,
            });
          }
        }),
    );
  };
  try {
    await Promise.race([flush(), cutoff]);
  } catch (error) {
    console.warn(
      "[hard-deletion] final runtime removals unavailable",
      error instanceof Error ? error.name : "unknown",
    );
  } finally {
    clearTimeout(timer);
  }
}
