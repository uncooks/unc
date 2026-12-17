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
const remote = sql`coalesce((${journal.destination}->>'provider' in ('github','gitlab') and ${journal.destination}#>>'{coordinates,authority,mode}'='remote'),false)`;
export const unresolvedRemoteSendSql = sql`(${remote} and ${journal.status} in ('sending','unconfirmed'))`;
export function outboundLaneSql(staged: boolean) {
  return staged
    ? sql`(${remote} and ((${journal.op}='post' and ${journal.actor}->>'kind'='agent' and ${journal.channelId} is not null and ${journal.taskId} is not null) or
 (${journal.op}='identity_prompt' and ${journal.subjectKind}='connection_user' and ${journal.actor}->>'kind'='system' and ${journal.identityHoldId} is not null and ${journal.taskId} is null and ${journal.channelId} is null and ${journal.projectId} is null and ${journal.deliveryId} is null)))`
    : sql`not ${remote}`;
}

export const replyOwnersOpen = sql`not exists(select from accounts a where a.id=integration_outbox.account_id and a.deletion_started_at is not null)
          and not exists(select from projects p where p.canvas_deletion_started_at is not null and p.id in
          (integration_outbox.project_id,integration_outbox.destination#>>'{coordinates,sourceAuthority,anchor,projectId}'))`;
