import { sql } from "drizzle-orm";
import { integrationOutbox as journal } from "@/server/db/schema";
import type { OutboxRow } from "../routing/registry";
import type { JsonObject } from "@/lib/json-value";

/** Use immutable enqueue evidence, not the current channel or the installed workers. */
export function remoteCoordinates(coordinates: JsonObject) {
  const a = coordinates.authority;
  return (
    coordinates.stagedUnproven === true ||
    (!!a && typeof a === "object" && !Array.isArray(a) && a.mode === "remote")
  );
}
export function stagedOperation(op: OutboxRow) {
  return (
    (op.destination.provider === "github" || op.destination.provider === "gitlab") &&
    remoteCoordinates(op.destination.coordinates)
  );
}
/** Only lifecycle snapshots and exact disclosure shares are system replies. */
export function forgeReplyOperation(row: OutboxRow) {
  if (row.op === "post") return row.actor?.kind === "agent";
  const p = row.payload;
  if (
    row.subjectKind !== "task_channel" ||
    !row.taskId ||
    !row.channelId ||
    row.op !== "result_card" ||
    row.actor?.kind !== "system" ||
    !("op" in p) ||
    p.op !== "result_card" ||
    p.notice ||
    p.automaticResult
  )
    return false;
  if (p.phase === "review") {
    return (
      row.laneRole === null &&
      row.lifecycleSeq === null &&
      !!row.disclosureGrantId &&
      row.disclosureGeneration !== null &&
      row.idempotencyKey === `result-disclosure:${row.disclosureGrantId}:${row.channelId}`
    );
  }
  return (
    !row.disclosureGrantId &&
    row.disclosureGeneration === null &&
    row.laneRole === "terminal" &&
    row.lifecycleSeq !== null &&
    p.result.status === "completed" &&
    p.result.summary === p.text &&
    row.idempotencyKey.startsWith(`result:${row.taskId}:`) &&
    row.idempotencyKey.endsWith(`:${row.channelId}`)
  );
}
export function stagedPrompt(op: OutboxRow) {
  return (
    stagedOperation(op) &&
    op.op === "identity_prompt" &&
    op.subjectKind === "connection_user" &&
    op.actor?.kind === "system" &&
    !!op.identityHoldId &&
    !op.taskId &&
    !op.channelId &&
    !op.projectId &&
    !op.deliveryId
  );
}
export function unresolvedRemoteSend(op: OutboxRow) {
  return stagedOperation(op) && (op.status === "sending" || op.status === "unconfirmed");
}
const forge = sql`coalesce((${journal.destination}->>'provider' in ('github','gitlab')),false)`;
const remote = sql`coalesce((${forge} and ${journal.destination}#>>'{coordinates,authority,mode}'='remote'),false)`;
export const unresolvedRemoteSendSql = sql`(${remote} and ${journal.status} in ('sending','unconfirmed'))`;
export function outboundLaneSql(staged: boolean) {
  return staged
    ? sql`(${remote} and ((${journal.op}='post' and ${journal.actor}->>'kind'='agent' and ${journal.channelId} is not null and ${journal.taskId} is not null) or
 (${journal.op}='result_card' and ${journal.actor}->>'kind'='system' and ${journal.subjectKind}='task_channel'
    and ${journal.taskId} is not null and ${journal.channelId} is not null and (
      (${journal.laneRole}='terminal' and ${journal.lifecycleSeq} is not null and ${journal.disclosureGrantId} is null)
      or (${journal.payload}->>'phase'='review' and ${journal.disclosureGrantId} is not null and ${journal.disclosureGeneration} is not null))) or
 (${journal.op}='identity_prompt'  and ${journal.subjectKind}='connection_user' and ${journal.actor}->>'kind'='system' and ${journal.identityHoldId} is not null and ${journal.taskId} is null and ${journal.channelId} is null and ${journal.projectId} is null and ${journal.deliveryId} is null)))`
    : sql`not ${forge}`;
}

export function replyEndpoint(project: ReturnType<typeof sql>) {
  return sql`${project} in (${journal.projectId},${journal.destination}#>>'{coordinates,authority,anchor,projectId}',${journal.destination}#>>'{coordinates,sourceAuthority,anchor,projectId}')`;
}
export const replyOwnersOpen = sql`(select a.deletion_started_at is null from accounts a where a.id=integration_outbox.account_id) is not false
          and not exists(select from projects p where p.canvas_deletion_started_at is not null and ${replyEndpoint(sql`p.id`)})`;
