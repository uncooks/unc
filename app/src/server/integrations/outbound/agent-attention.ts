import { enqueueOutboxOp } from "./enqueue";
import { markOutboxBearingTx } from "./errors";
import { and, asc, desc, eq, like, ne } from "drizzle-orm";
import { AGENT_ERROR_POLICY } from "@/lib/agent-error-policy";
import { normalizeErrorKind } from "@/lib/agent-error-kind";
import type { AgentRecoveryOutcome } from "@/lib/agent-error-copy";
import type { AppDb } from "@/server/db/client";
import { agents, integrationOutbox, projects, taskChannels, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { automaticDeliveryChannels } from "./channels";
import { getIntegrationProvider } from "../routing/registry";

interface QuotaNoticeEvidence {
  held: boolean;
  previousReset: Date | null;
  previousOccurrence: Date | null;
  occurrence: Date;
  reset: Date | null;
}

/** Under the task lock, return a key to enqueue, or enrich the existing receipt and stay silent. */
async function quotaNoticeToEnqueue(
  tx: Tx,
  accountId: string,
  channelId: string,
  prefix: string,
  quota: QuotaNoticeEvidence,
): Promise<string | null> {
  const key = (kind: "reset" | "occurrence", at: Date) =>
    `${prefix}:${kind}:${at.toISOString()}:${channelId}`;
  const capKey = quota.reset ? key("reset", quota.reset) : key("occurrence", quota.occurrence);
  const scope = eq(integrationOutbox.accountId, accountId);
  const [known] = await tx
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(and(scope, eq(integrationOutbox.quotaCapKey, capKey)))
    .limit(1);
  if (known) return null;
  if (!quota.held) return capKey;
  if (quota.previousReset) {
    return quota.reset && quota.reset.getTime() !== quota.previousReset.getTime() ? capKey : null;
  }

  // The delivery key is immutable, including when a webhook has already received it.
  // Promote only a new-format provisional receipt; legacy and pruned receipts stay silent.
  const [prior] = await tx
    .select({ id: integrationOutbox.id, key: integrationOutbox.quotaCapKey })
    .from(integrationOutbox)
    .where(
      and(
        scope,
        eq(integrationOutbox.channelId, channelId),
        quota.previousOccurrence
          ? eq(integrationOutbox.quotaCapKey, key("occurrence", quota.previousOccurrence))
          : like(integrationOutbox.idempotencyKey, `${prefix}:%`),
      ),
    )
    .orderBy(desc(integrationOutbox.createdAt), desc(integrationOutbox.id))
    .limit(1);
  if (prior?.key?.startsWith(`${prefix}:occurrence:`)) {
    await tx
      .update(integrationOutbox)
      .set({ quotaCapKey: capKey })
      .where(eq(integrationOutbox.id, prior.id));
  }
  return null;
}

/** Neutral attention fact, emitted by the writer that proves the new error occurrence. */
export async function armAgentAttentionNotice(
  db: AppDb | Tx,
  args: {
    taskId: string;
    agentId: number;
    errorType: string | null;
    quota?: QuotaNoticeEvidence;
    recovery?: AgentRecoveryOutcome | null;
    now?: Date;
  },
): Promise<boolean> {
  if (!args.errorType) return false;
  const body = agentAttentionBody(args.errorType, args.recovery);
  if (
    !body ||
    (AGENT_ERROR_POLICY[normalizeErrorKind(args.errorType)] === "retry" &&
      args.recovery !== "exhausted")
  )
    return false;
  const run = async (tx: Tx) => {
    markOutboxBearingTx(tx);
    const [task] = await tx
      .select({
        integrationOriginChannelKey: tasks.integrationOriginChannelKey,
        accountId: projects.accountId,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, args.taskId))
      .for(TASK_ROW_LOCK, { of: tasks });
    const [coordinator] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, args.taskId), eq(agents.wireName, "coordinator")));
    if (!task || coordinator?.id !== args.agentId) return false;
    const channels = await tx
      .select()
      .from(taskChannels)
      .where(and(eq(taskChannels.taskId, args.taskId), ne(taskChannels.status, "closed")))
      .orderBy(asc(taskChannels.id));
    const allowed = (await automaticDeliveryChannels(tx, args.taskId, channels)).filter(
      (channel) =>
        !channel.side &&
        getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.outbound?.postable,
    );
    const channel =
      allowed.find((candidate) => candidate.result) ??
      allowed.find((candidate) => candidate.logicalKey === task.integrationOriginChannelKey);
    if (!channel) return false;
    const prefix = `agent-attention:${args.agentId}:${args.errorType}`;
    const capKey = args.quota
      ? await quotaNoticeToEnqueue(tx, task.accountId, channel.id, prefix, args.quota)
      : null;
    if (args.quota && !capKey) return false;
    const queued = await enqueueOutboxOp(tx, {
      subject: { taskId: args.taskId, channelId: channel.id },
      op: "post",
      payload: { op: "post", text: body },
      actor: { kind: "system" },
      idempotencyKey:
        args.quota?.reset && capKey
          ? capKey
          : `${prefix}:${(args.now ?? new Date()).toISOString()}:${channel.id}`,
    });
    if (capKey) {
      await tx
        .update(integrationOutbox)
        .set({ quotaCapKey: capKey })
        .where(eq(integrationOutbox.id, queued.id));
    }
    return true;
  };
  return "rollback" in db ? run(db) : db.transaction(run);
}
export function agentAttentionBody(
  errorType: string,
  outcome?: AgentRecoveryOutcome | null,
): string | null {
  switch (errorType) {
    case "overloaded":
      return "My model provider kept turning me away because it's overloaded. I retried a few times and it hasn't cleared, so I've stopped here. Reply in this thread if you want me to try again.";
    case "rate_limited":
      return "My model provider is rate-limiting me and my retries haven't got through. I've stopped here for now — reply in this thread if you want me to try again.";
    case "network":
      return "I lost my connection to my model provider and couldn't get it back after several tries. I've stopped here. Reply in this thread if you want me to try again.";
    case "context_exhausted":
      return "This conversation has grown past what I can carry in one session, so I can't continue in the one I had. Someone with unc access needs to restart it.";
    case "quota_exceeded":
      // Armed means `retry_not_before` really does hold the provider's reset
      // instant and the scheduler will re-prompt at it. Unarmed means the
      // provider refused without saying when, nothing is scheduled, and the
      // thread would otherwise be told to relax about a task that is stuck.
      return outcome === "armed"
        ? "I've hit my usage limit and can't carry on with this right now. I'll pick it back up once the limit resets."
        : "I've hit my usage limit and can't carry on with this right now. My provider didn't say when it resets, so someone with unc access needs to start me again once it's back.";
    case "nudge_loop":
      return "I stopped making progress here and paused myself rather than keep going in circles. Reply in this thread if you want me to try again.";
    case "execution_repo_invalidated":
      return "The repository behind this task changed underneath me, so I can't continue in the session I had. Someone with unc access needs to restart it.";
    case "auth_failure":
      return "I can't reach my model provider — the credentials it uses were rejected. Someone with unc access needs to sort that out before I can continue.";
    case "insufficient_credits":
      return "My model provider account has run out of credits, so I can't continue. Someone with unc access needs to add credits and start me again.";
    case "policy_refusal":
      // Fixed copy. The provider's refusal message is shown in the unc UI
      // only, for the same reason no provider prose reaches this map.
      return "My model provider refused this request under its usage policy, so I've stopped. Someone with unc access needs to review the task before I continue.";
    case "permission_prompt":
      return "I'm stuck on a permission prompt I'm not allowed to answer myself. Someone with unc access needs to answer it in my terminal before I can continue.";
    default:
      return null;
  }
}
