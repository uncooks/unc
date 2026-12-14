/** E2E evidence only; this validator never authorizes or drives provider delivery. */
export interface SlackCardCompletionTarget {
  projectId: string;
  taskId: string;
  attemptId: string;
  projectionId: string;
  channelId: string;
  generation: number;
  channel: string;
  thread: string | null;
  messageTs: string | null;
}

export interface SlackCardCompletionEvidence {
  projectId: string;
  taskId: string;
  attemptId: string;
  projectionId: string;
  channelId: string;
  generation: number;
  queuedGeneration: number;
  sentRevision: number;
  desiredDeleted: boolean;
  createOpId: string | null;
  lastOpId: string | null;
  messageTs: string | null;
  channel: string | null;
  thread: string | null;
  renderOpId: string | null;
  renderProjectionId: string | null;
  renderGeneration: number | null;
  outboxId: string | null;
  outboxProjectId: string | null;
  outboxTaskId: string | null;
  outboxChannelId: string | null;
  op: string | null;
  status: string | null;
  providerMessageId: string | null;
  failureCode: string | null;
  claimPresent: boolean;
  reconcileClaimPresent: boolean;
}

interface CardMessageEvidence {
  channel: string;
  ts: string;
  threadTs: string | null;
  entity: { externalRefId: string | null } | null;
}

export function slackCardCompletion(
  expected: SlackCardCompletionTarget,
  rows: readonly SlackCardCompletionEvidence[],
  messages: readonly CardMessageEvidence[],
): "ready" | "pending" | "failed" | "ambiguous" | "invalid" {
  const matches = rows.filter((row) => row.projectionId === expected.projectionId);
  const row = matches[0];
  if (matches.length !== 1 || !row) return "invalid";
  if (
    !Number.isSafeInteger(expected.generation) ||
    expected.generation < 1 ||
    row.projectId !== expected.projectId ||
    row.taskId !== expected.taskId ||
    row.attemptId !== expected.attemptId ||
    row.channelId !== expected.channelId ||
    row.channel !== expected.channel ||
    row.thread !== expected.thread ||
    row.generation !== expected.generation ||
    row.queuedGeneration > expected.generation ||
    row.desiredDeleted
  )
    return "invalid";
  if (row.queuedGeneration < expected.generation) return "pending";
  if (
    !row.renderOpId ||
    row.renderProjectionId !== expected.projectionId ||
    row.renderGeneration !== expected.generation ||
    row.lastOpId !== row.renderOpId ||
    row.outboxId !== row.renderOpId ||
    row.outboxProjectId !== expected.projectId ||
    row.outboxTaskId !== expected.taskId ||
    row.outboxChannelId !== expected.channelId ||
    !row.createOpId ||
    (row.op === "result_card" ? row.createOpId !== row.renderOpId : row.op !== "update")
  )
    return "invalid";
  if (row.status === "failed") return "failed";
  if (row.status === "unconfirmed") return "ambiguous";
  if (row.status === "pending" || row.status === "sending") return "pending";
  if (
    row.status !== "sent" ||
    row.failureCode !== null ||
    row.claimPresent ||
    row.reconcileClaimPresent ||
    row.sentRevision !== expected.generation ||
    !row.messageTs ||
    row.providerMessageId !== row.messageTs ||
    (expected.messageTs !== null && expected.messageTs !== row.messageTs)
  )
    return "invalid";
  const ownMessages = messages.filter(
    (message) => message.entity?.externalRefId === expected.projectionId,
  );
  if (!ownMessages.length) return "pending";
  return ownMessages.length === 1 &&
    ownMessages[0]?.channel === expected.channel &&
    ownMessages[0].threadTs === expected.thread &&
    ownMessages[0].ts === row.messageTs
    ? "ready"
    : "invalid";
}
