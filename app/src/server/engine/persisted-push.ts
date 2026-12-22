import type { gitPushRequests, taskEffects } from "@/server/db/schema";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";

type Push = typeof gitPushRequests.$inferSelect;
type Effect = Pick<typeof taskEffects.$inferSelect, "id" | "target" | "payload" | "taskId">;

export const AUTO_PUSH_RETRY_LIMIT = 3;
export const retryPushId = (effectId: string, attempt: number) =>
  derivedWireCommandId(`auto-push:${effectId}:${String(attempt)}`);

/** The stable target names the first reservation. Backoff consumes a retry
 * number even when an offline runtime prevents insertion of a new request. */
export function persistedPush(effect: Effect, pushes: Push[]) {
  if (!effect.payload || typeof effect.payload !== "object") return null;
  const { autoRetry, retryOf, ...initial } = effect.payload as {
    autoRetry?: number;
    retryOf?: string;
  };
  const parsed = EFFECT_INTENT_SPECS.git_push.payloadSchema.safeParse(initial);
  if (!parsed.success) return null;
  const { pushId, sshExecution } = parsed.data;
  const attempt = autoRetry ?? 0;
  if (
    typeof attempt !== "number" ||
    !Number.isInteger(attempt) ||
    attempt < 0 ||
    attempt > AUTO_PUSH_RETRY_LIMIT ||
    (attempt
      ? sshExecution || pushId !== retryPushId(effect.id, attempt) || typeof retryOf !== "string"
      : autoRetry !== undefined || retryOf !== undefined || pushId !== effect.target)
  )
    return null;

  const owned = pushes.filter((p) => p.ownerEffectId === effect.id);
  const first = owned.find((p) => p.id === effect.target);
  if (!first || (attempt && first.origin !== "auto") || !!sshExecution !== (first.origin === "ssh"))
    return null;
  const remaining = new Set(owned);
  let current: Push | undefined;
  for (let n = 0; n <= attempt; n++) {
    const id = n ? retryPushId(effect.id, n) : effect.target;
    if (n === attempt && n && current?.id !== retryOf) return null;
    let row = owned.find((p) => p.id === id);
    if (!row && pushes.some((p) => p.id === id)) return null;
    if (!row && n < attempt) continue;
    if (current && current.state !== "failed") return null;
    current = row;
    while (row) {
      if (
        !remaining.delete(row) ||
        row.taskId !== effect.taskId ||
        row.origin !== first.origin ||
        row.actorUserId !== first.actorUserId ||
        row.projectId !== first.projectId ||
        row.coordinatorAgentId !== first.coordinatorAgentId ||
        row.runtimeId !== first.runtimeId ||
        row.branch !== first.branch ||
        row.gitProvider !== first.gitProvider ||
        row.repoUrl !== first.repoUrl ||
        row.forgeRepoId !== first.forgeRepoId ||
        row.codeTargetEpoch !== first.codeTargetEpoch ||
        (row.id === id && row.credentialReissueOf !== null)
      )
        return null;
      current = row;
      const parentId = row.id;
      row = pushes.find((p) => p.credentialReissueOf === parentId);
      if (row && current.state !== "failed") return null;
    }
  }
  return remaining.size ? null : { current };
}
