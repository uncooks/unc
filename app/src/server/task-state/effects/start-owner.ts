import type { TaskEffectRow } from "./claim";

/** Effects that can own starting a process-less agent. */
export function isAgentStartOwnerEffect(
  effect: Pick<TaskEffectRow, "effectKind" | "payload">,
): boolean {
  if (
    effect.effectKind === "agent_spawn_request" ||
    effect.effectKind === "runtime_spawn" ||
    effect.effectKind === "runtime_wake"
  )
    return true;
  if (effect.effectKind !== "db_repair") return false;
  const payload = effect.payload as { repairKey?: string } | null;
  return (
    typeof payload?.repairKey === "string" &&
    (payload.repairKey.startsWith("agent_spawn:") ||
      payload.repairKey.startsWith("conversation_revive:") ||
      payload.repairKey.startsWith("conversation_wake:"))
  );
}

/** Live lease states describe the same start ownership; ACK/backoff metadata do not change it. */
export function startOwnerEffectChanged(before: TaskEffectRow, after?: TaskEffectRow): boolean {
  if (!isAgentStartOwnerEffect(before)) return false;
  if (!after) return true;
  const membership = (effect: TaskEffectRow) =>
    effect.state === "pending" || effect.state === "leased" || effect.state === "ambiguous"
      ? "live"
      : effect.effectKind === "runtime_wake" && effect.state === "succeeded"
        ? "input"
        : "none";
  return (
    membership(before) !== membership(after) ||
    before.runtimeId !== after.runtimeId ||
    before.agentId !== after.agentId ||
    before.executionGeneration !== after.executionGeneration ||
    before.spawnIncarnationId !== after.spawnIncarnationId ||
    before.capacityWaitingSince?.getTime() !== after.capacityWaitingSince?.getTime() ||
    before.target !== after.target
  );
}
