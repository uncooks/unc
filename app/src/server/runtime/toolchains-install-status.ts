import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agents, runtimes, type RuntimeToolchainsStatus } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { insertChatFailureEvents } from "@/server/engine/chat-failure-events";
import { runtimeConnectedSql } from "./presence";
import type { RuntimeSignal } from "./protocol";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "./session-authority";

export const TOOLCHAINS_PREPARING_MAX = 11 * 60_000;

function runtimeToolchainsStatusSql() {
  return sql<RuntimeToolchainsStatus | null>`case
    when ${runtimes.toolchainsStatus} = 'preparing' and (
      ${runtimes.toolchainsStartedAt} is null
      or ${runtimes.toolchainsStartedAt} + ${TOOLCHAINS_PREPARING_MAX} * interval '1 millisecond' <= now()
    ) then null
    else ${runtimes.toolchainsStatus}
  end`;
}

/** Sample the installation and the durable socket state in the same statement. */
export const runtimeToolchainsViewProjection = {
  socketConnected: sql<boolean>`${runtimeConnectedSql()}`,
  toolchainsStatus: runtimeToolchainsStatusSql(),
  toolchainsStartedAt: runtimes.toolchainsStartedAt,
};

export function runtimeToolchainsView(row: {
  socketConnected: boolean;
  toolchainsStatus: RuntimeToolchainsStatus | null;
  toolchainsStartedAt: Date | null;
}) {
  if (row.toolchainsStatus === "preparing") {
    const startedAt = row.toolchainsStartedAt;
    if (row.socketConnected && startedAt) {
      return {
        toolchainsStatus: row.toolchainsStatus,
        toolchainsPreparingUntil: new Date(
          startedAt.getTime() + TOOLCHAINS_PREPARING_MAX,
        ).toISOString(),
      };
    }
    return { toolchainsStatus: null, toolchainsPreparingUntil: null };
  }
  return { toolchainsStatus: row.toolchainsStatus, toolchainsPreparingUntil: null };
}

export const clearedToolchainsInstall = {
  toolchainsStatus: null,
  toolchainsInstallRunId: null,
  toolchainsInstanceId: null,
  toolchainsStartedAt: null,
  toolchainsFinishedAt: null,
  toolchainsError: null,
  toolchainsErrorTail: null,
};

async function lockRuntimeInstall(tx: AppDbOrTx, runtimeId: string) {
  const [row] = await tx
    .select({
      name: runtimes.name,
      activeInstanceId: runtimes.activeInstanceId,
      instanceId: runtimes.toolchainsInstanceId,
      installRunId: runtimes.toolchainsInstallRunId,
      status: runtimes.toolchainsStatus,
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .for("update")
    .limit(1);
  return row;
}

/** Call under the authenticated runtime's authority fence, including for the fast-path ack. */
export async function recordToolchainsPreparing(
  tx: AppDbOrTx,
  runtimeId: string,
  installRunId: string,
  signalInstanceId?: string,
): Promise<boolean> {
  const runtime = await lockRuntimeInstall(tx, runtimeId);
  if (!runtime) return false;
  const currentInstance = runtime.activeInstanceId ?? runtime.instanceId;
  // A command ack has no instance field. Its exact session supplies the boot identity.
  const instanceId = signalInstanceId ?? currentInstance;
  if (!instanceId || (currentInstance !== null && currentInstance !== instanceId)) return false;
  // There is exactly one install run per boot. A duplicate cannot move the
  // start timestamp, and a late start cannot reopen a committed terminal.
  if (runtime.installRunId !== null) return false;
  await tx
    .update(runtimes)
    .set({
      ...clearedToolchainsInstall,
      toolchainsStatus: "preparing",
      toolchainsInstallRunId: installRunId,
      toolchainsInstanceId: instanceId,
      toolchainsStartedAt: dbNow(),
    })
    .where(eq(runtimes.id, runtimeId));
  return true;
}

type Finished = Extract<RuntimeSignal, { type: "ToolchainsInstallFinished" }>;

export async function recordToolchainsFinished(
  tx: AppDbOrTx,
  runtimeId: string,
  signal: Finished,
): Promise<boolean> {
  if ("$client" in tx) throw new Error("Toolchain install completion requires a transaction");
  const runtime = await lockRuntimeInstall(tx, runtimeId);
  if (!runtime || (runtime.activeInstanceId ?? runtime.instanceId) !== signal.instanceId)
    return false;
  if (
    runtime.installRunId !== null &&
    (runtime.installRunId !== signal.installRunId ||
      runtime.instanceId !== signal.instanceId ||
      runtime.status !== "preparing")
  )
    return false;

  const failed = signal.outcome !== "ok";
  const failureReason = signal.outcome === "timedOut" ? "timed out after 10 min" : "install failed";
  await tx
    .update(runtimes)
    .set({
      toolchainsStatus: failed ? "failed" : "ready",
      toolchainsInstallRunId: signal.installRunId,
      toolchainsInstanceId: signal.instanceId,
      toolchainsFinishedAt: dbNow(),
      toolchainsError: failed ? (signal.error ?? failureReason) : null,
      toolchainsErrorTail: failed ? (signal.errorTail ?? null) : null,
    })
    .where(eq(runtimes.id, runtimeId));

  if (failed && signal.waitedAgents.length > 0) {
    await postInstallFailure(tx, runtimeId, runtime.name, signal, failureReason);
  }
  return true;
}

async function postInstallFailure(
  tx: Tx,
  runtimeId: string,
  runtimeName: string,
  signal: Finished,
  failureReason: string,
): Promise<void> {
  const expected = new Map<number, Set<string>>();
  for (const { agentId, executionGeneration, spawnIncarnationId } of signal.waitedAgents) {
    // Wire IDs are opaque but only a database serial can identify a task owner.
    const id = Number(agentId);
    if (
      !/^\d+$/.test(agentId) ||
      id < 1 ||
      id > 2_147_483_647 ||
      executionGeneration > 2_147_483_647
    )
      continue;
    const identities = expected.get(id) ?? new Set<string>();
    identities.add(`${String(executionGeneration)}:${spawnIncarnationId}`);
    expected.set(id, identities);
  }
  if (expected.size === 0) return;
  const rows = await tx
    .select({
      id: agents.id,
      taskId: agents.taskId,
      generation: agents.executionGeneration,
      incarnation: agents.turnIncarnationId,
    })
    .from(agents)
    .where(and(eq(agents.runtimeId, runtimeId), inArray(agents.id, [...expected.keys()])))
    .orderBy(asc(agents.id))
    .for("update");
  const taskIds = new Set<string>();
  for (const row of rows) {
    if (
      row.incarnation &&
      expected.get(row.id)?.has(`${String(row.generation)}:${row.incarnation}`)
    )
      taskIds.add(row.taskId);
  }
  await insertChatFailureEvents(
    tx,
    [...taskIds].map((taskId) => ({
      taskId,
      agentId: null,
      dedupeKey: `toolchain-install:${runtimeId}:${signal.installRunId}`,
      payload: {
        type: "SystemExternalFailed",
        operation: "toolchain_install",
        reason: `Runtime ${runtimeName} could not install its toolchains (${failureReason}). Agents started without them.`,
        ...(signal.errorTail === undefined ? {} : { errorTail: signal.errorTail }),
      },
    })),
  );
}
