import { and, eq, inArray, or, sql } from "drizzle-orm";
import { AGENT_ERROR_POLICY } from "@/lib/agent-error-policy";
import { type AgentErrorKind, normalizeErrorKind } from "@/lib/agent-error-kind";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import type { AppDb } from "@/server/db/client";
import { isRetiredAgent } from "@/server/db/lifecycle";
import { agents, events, taskEffects, taskStates } from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  lifecycleCommandDedupeKey,
  TerminalPreconditionFailedError,
} from "@/server/task-state/terminal-writers";
import type { Tx } from "@/server/task-state/tx";

/**
 * A coordinator's automatic recovery gave up, or never existed: its
 * provider-error retries are spent, the restart cap refused its respawn, or its
 * error kind has no automatic recovery at all (`no_recovery`, a
 * `user_action` kind a human cannot fix in the live session). The task then fails instead of staying degraded, so a
 * parent coordinator hears `failed <ref>` and Manual Start can still
 * revive it. Quota parks are not exhaustion: the reset time moves those along
 * in place.
 */
export type CoordinatorExhaustionReason = "retries" | "restart_cap";

/**
 * How long a `user_action` coordinator error waits before it fails the task.
 * These provider codes are the runtime's own provisional or self-recovering
 * verdicts: a delivery it could not confirm, a turn or startup that stalled, an
 * `API Error:` frame the harness may still retry past. Each is followed by
 * either recovery or a sharper classification within minutes.
 */
export const NO_RECOVERY_SETTLE_SECONDS = 300;
const PROVISIONAL_UNKNOWN_PROVIDER_CODES: ReadonlySet<string> = new Set([
  "input_delivery_unconfirmed",
  "turn_stalled",
  "startup_stalled",
  "api_error",
]);

/**
 * `user_action` kinds that arm no no-recovery close, so the task stays open
 * and degraded and its errored process is not stopped by that close
 * (`runtime_stop` on a failed closure). Some recoveries need that process: a
 * Claude coordinator's `/login` runs in its terminal, and a permission prompt
 * is answered there. Adapters whose sign-in runs out of process are unaffected.
 */
const LIVE_SESSION_RECOVERY_KINDS: ReadonlySet<AgentErrorKind> = new Set([
  "auth_failure",
  "permission_prompt",
]);

/**
 * Seconds a `user_action` occurrence settles before closing; null when the kind
 * recovers itself or a human recovers it in the live session.
 */
export function coordinatorNoRecoverySettleSeconds(
  kind: string | null,
  providerCode: string | null,
): number | null {
  if (kind === null) return null;
  const normalized: AgentErrorKind = normalizeErrorKind(kind);
  if (AGENT_ERROR_POLICY[normalized] !== "user_action") return null;
  if (LIVE_SESSION_RECOVERY_KINDS.has(normalized)) return null;
  return normalized === "unknown" &&
    providerCode !== null &&
    PROVISIONAL_UNKNOWN_PROVIDER_CODES.has(providerCode)
    ? NO_RECOVERY_SETTLE_SECONDS
    : 0;
}

const NO_RECOVERY_PHASES: ReadonlySet<string> = new Set(["plan", "execute", "assess"]);

type NoRecoveryAgent = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "wireName"
  | "executionGeneration"
  | "runtimeId"
  | "lastErrorKind"
  | "lastErrorProviderCode"
  | "lastErrorAt"
>;

/**
 * Arm the close for one coordinator error occurrence (`last_error_at`) whose
 * kind has no automatic recovery. Returns the settle it armed with, or null
 * when nothing was armed.
 *
 * The signal arms once per occurrence. A reconnect that confirms a process the
 * socket loss left unconfirmed re-arms under its own lifecycle event, because
 * the handler leaves a provisional occurrence alone while the process is
 * unconfirmed; the delay is then what remains of the original settle.
 *
 * A connected runtime is required to arm a no-recovery occurrence.
 */
export async function armCoordinatorNoRecoveryFailure(
  tx: Tx,
  input: {
    agent: NoRecoveryAgent;
    armedBy: { kind: "signal" } | { kind: "reconcile"; lifecycleEventId: string };
    now?: Date;
  },
): Promise<number | null> {
  const { agent } = input;
  if (agent.wireName !== COORDINATOR_WIRE_NAME) return null;
  if (agent.lastErrorKind === null || agent.lastErrorAt === null || agent.runtimeId === null)
    return null;
  const settle = coordinatorNoRecoverySettleSeconds(
    agent.lastErrorKind,
    agent.lastErrorProviderCode,
  );
  if (settle === null) return null;
  if (!(await isRuntimeConnectedDb(tx, agent.runtimeId))) return null;
  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (!state) throw new Error("coordinator no-recovery lifecycle owner is missing");
  if (!NO_RECOVERY_PHASES.has(state.phase)) return null;
  const now = input.now ?? new Date();
  const delaySeconds =
    input.armedBy.kind === "signal"
      ? settle
      : Math.max(
          0,
          Math.ceil((agent.lastErrorAt.getTime() + settle * 1000 - now.getTime()) / 1000),
        );
  const payload = {
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    reason: "no_recovery" as const,
    errorKind: agent.lastErrorKind,
    providerCode: agent.lastErrorProviderCode,
    lastErrorAt: agent.lastErrorAt.toISOString(),
  };
  await armOriginKeyEffects(
    tx,
    {
      taskId: agent.taskId,
      originKey: stableTaskEffectOriginKey(
        "coordinator_no_recovery",
        [
          agent.id,
          agent.executionGeneration,
          agent.lastErrorAt.getTime(),
          ...(input.armedBy.kind === "signal"
            ? ["signal"]
            : ["reconcile", input.armedBy.lifecycleEventId]),
        ].join(":"),
      ),
      originCycle: state.cycle,
    },
    preallocateEffectIntents([
      {
        kind: "coordinator_exhaustion_failure",
        target: agent.taskId,
        payload,
        ...(delaySeconds > 0 ? { delaySeconds } : {}),
      },
    ]),
  );
  return delaySeconds;
}

type ExhaustionAgent = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "wireName"
  | "executionGeneration"
  | "lastErrorKind"
  | "restartAttempts"
  | "autoStartCount"
>;

/** A null kind is a plain crash loop; otherwise only a `retry`-policy kind exhausts. */
export function exhaustibleErrorKind(kind: string | null): boolean {
  return kind === null || AGENT_ERROR_POLICY[normalizeErrorKind(kind)] === "retry";
}

/**
 * Arm the close for this exact exhaustion snapshot. The origin covers the whole
 * payload, so a replay of one snapshot dedupes and a fresher snapshot (a kind
 * upgrade, the other producer) arms its own effect instead of colliding.
 */
export async function armCoordinatorExhaustionFailure(
  tx: Tx,
  input: { agent: ExhaustionAgent; reason: CoordinatorExhaustionReason; occurrenceId?: string },
): Promise<void> {
  const { agent } = input;
  if (agent.wireName !== COORDINATOR_WIRE_NAME) return;
  if (!exhaustibleErrorKind(agent.lastErrorKind)) return;
  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (!state) throw new Error("coordinator exhaustion lifecycle owner is missing");
  if (state.phase !== "plan" && state.phase !== "execute") return;
  const payload = {
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    reason: input.reason,
    errorKind: agent.lastErrorKind,
    restartAttempts: agent.restartAttempts,
    autoStartCount: agent.autoStartCount,
  };
  await armOriginKeyEffects(
    tx,
    {
      taskId: agent.taskId,
      originKey: stableTaskEffectOriginKey(
        "coordinator_exhaustion",
        [
          agent.id,
          agent.executionGeneration,
          agent.autoStartCount,
          agent.restartAttempts,
          input.reason,
          agent.lastErrorKind ?? "none",
          input.occurrenceId ?? "",
        ].join(":"),
      ),
      originCycle: state.cycle,
    },
    preallocateEffectIntents([
      { kind: "coordinator_exhaustion_failure", target: agent.taskId, payload },
    ]),
  );
}

const EXHAUSTION_PHASES: ReadonlySet<string> = new Set(["plan", "execute"]);

export async function handleCoordinatorExhaustionFailure(
  effect: TaskEffectRow,
  context: { db: AppDb },
) {
  const parsed = EFFECT_INTENT_SPECS.coordinator_exhaustion_failure.payloadSchema.safeParse(
    effect.payload,
  );
  if (!parsed.success || effect.leaseToken === null) {
    return { outcome: "compensated" as const, error: "invalid_payload" };
  }
  const payload = parsed.data;
  const commandId = `coordinator-exhaustion:${effect.id}`;
  let closed: Awaited<ReturnType<typeof claimTaskCloseTransition>>;
  try {
    closed = await claimTaskCloseTransition(context.db, effect.taskId, {
      status: "failed",
      cause: "runtime",
      commandId,
      ingress: "effect_callback",
      actionOwner: { ownerKind: "task", ownerId: null },
      terminalEvidence: {
        kind: "effect_callback",
        effectId: effect.id,
        leaseToken: effect.leaseToken,
      },
      failureReason:
        payload.reason === "no_recovery"
          ? `coordinator provider error has no automatic recovery (${payload.errorKind})`
          : payload.reason === "retries"
            ? `coordinator provider retries exhausted (${payload.errorKind ?? "unknown"})`
            : "coordinator restart limit reached",
      precondition: async (tx, locked) => {
        const phases = payload.reason === "no_recovery" ? NO_RECOVERY_PHASES : EXHAUSTION_PHASES;
        if (!phases.has(locked.state.phase)) return false;
        if (locked.state.cycle !== effect.originCycle) return false;
        const [agent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, payload.agentId), eq(agents.taskId, effect.taskId)))
          .for("update")
          .limit(1);
        // The exact committed exhaustion: a user reset, a newer error, a start
        // or a retirement each changes one of these, and the task stays open.
        if (!agent) return false;
        // A user's admitted Start is recovery already in progress.
        if (await manualStartInFlight(tx, agent)) return false;
        if (
          agent.wireName !== COORDINATOR_WIRE_NAME ||
          agent.executionGeneration !== payload.executionGeneration ||
          agent.retryNotBefore !== null ||
          agent.stopReason !== null ||
          isRetiredAgent(agent) ||
          agent.lastErrorKind !== payload.errorKind
        )
          return false;
        if (payload.reason !== "no_recovery") {
          return (
            agent.state === "errored" &&
            exhaustibleErrorKind(agent.lastErrorKind) &&
            agent.restartAttempts === payload.restartAttempts &&
            (payload.autoStartCount === undefined ||
              (agent.errorType === "restart_loop" &&
                agent.autoStartCount === payload.autoStartCount))
          );
        }
        // The same occurrence, still unrecovered: an errored row, or the
        // process that carried it has exited. A socket loss leaves the process
        // unconfirmed; a provisional occurrence then waits for the reconnect
        // to confirm it, which re-arms this close.
        const settle = coordinatorNoRecoverySettleSeconds(
          agent.lastErrorKind,
          agent.lastErrorProviderCode,
        );
        return (
          settle !== null &&
          agent.lastErrorAt?.toISOString() === payload.lastErrorAt &&
          agent.lastErrorProviderCode === payload.providerCode &&
          agent.intentionalStopAt === null &&
          agent.shutdownRequestedAt === null &&
          (agent.state === "errored" || (agent.state === "unknown" && agent.pid === null)) &&
          !(agent.processUnconfirmedAt !== null && settle > 0)
        );
      },
    });
  } catch (error) {
    if (error instanceof TerminalPreconditionFailedError)
      return { outcome: "compensated" as const, error: "coordinator exhaustion is not current" };
    throw error;
  }
  // Null means the task was already closed: by this effect's own earlier
  // attempt (a replay), or by another command, which this effect did not do.
  if (closed === null && !(await closedByThisCommand(context.db, effect.taskId, commandId)))
    return { outcome: "compensated" as const, error: "task was closed by another command" };
  // `succeeded`, not `settled`: the close writes nothing to `task_effects`, so
  // the dispatcher still owes this row its `completeEffect`.
  return { outcome: "succeeded" as const };
}

async function closedByThisCommand(db: AppDb, taskId: string, commandId: string) {
  const [recorded] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(eq(events.taskId, taskId), eq(events.dedupeKey, lifecycleCommandDedupeKey(commandId))),
    )
    .limit(1);
  return recorded !== undefined;
}

/**
 * A user's Start already admitted for this agent generation: its spawn request
 * or converted spawn carries `restartBudget: manual_reset` until the send
 * resets the budget columns. Automatic recovery carries no such budget and does
 * not fence the close: it would meet the same cap again.
 */
async function manualStartInFlight(
  tx: Tx,
  agent: { id: number; taskId: string; executionGeneration: number },
): Promise<boolean> {
  const [owner] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        sql`${taskEffects.payload}->>'restartBudget' = 'manual_reset'`,
        or(
          and(
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, `${agent.id}:${agent.executionGeneration}`),
          ),
          and(
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.agentId, String(agent.id)),
            eq(taskEffects.executionGeneration, agent.executionGeneration),
          ),
        ),
      ),
    )
    .limit(1);
  return owner !== undefined;
}
