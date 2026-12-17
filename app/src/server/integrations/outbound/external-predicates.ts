import { sql, type SQL } from "drizzle-orm";
import { externalFailureCauses } from "@/server/db/schema";
import {
  externalCauseKeySeekSql,
  externalBlockedWorkSql,
} from "@/server/external-failure/predicates";
interface EnqueueCauseObservation {
  workKind: string;
  firstFailedAt: string | null;
  resetAt: string | null;
  blocked: boolean;
}
export interface EnqueueObservation {
  causes: EnqueueCauseObservation[];
  pending: boolean;
}
function outboxCauseSelection(intent: "send" | "current") {
  const destination = sql`integration_outbox.destination`;
  const provider = sql<string>`(${destination}->>'provider')`;
  const connection = sql<string>`(${destination}->'connection'->>'connectionKey')`;
  const coordinates = sql`(${destination}->'coordinates')`;
  const mutation = sql`CASE integration_outbox.op
    WHEN 'update' THEN 'updateComment' WHEN 'delete' THEN 'deleteComment'
    WHEN 'reaction' THEN CASE WHEN integration_outbox.payload->>'remove' = 'true' THEN 'removeReaction' ELSE 'addReaction' END
    ELSE 'postComment' END`;
  const sendOperations = sql`CASE WHEN ${provider} = 'outgoing_webhook' THEN ARRAY['POST']
    WHEN ${provider} IN ('github','gitlab') THEN ARRAY['getCommentTarget','getPostingIdentity',${mutation}]
    WHEN ${provider} = 'slack' THEN CASE integration_outbox.op
      WHEN 'upload' THEN ARRAY['files.getUploadURLExternal','files.upload','files.completeUploadExternal']
      WHEN 'status' THEN ARRAY['chat.update','assistant.threads.setStatus']
      WHEN 'identity_prompt' THEN ARRAY['conversations.info','conversations.open','chat.postEphemeral','chat.postMessage']
      WHEN 'user_notice' THEN ARRAY['conversations.info','conversations.open','chat.postEphemeral','chat.postMessage']
      ELSE ARRAY[CASE integration_outbox.op WHEN 'update' THEN 'chat.update' WHEN 'delete' THEN 'chat.delete'
        WHEN 'reaction' THEN CASE WHEN integration_outbox.payload->>'remove' = 'true' THEN 'reactions.remove' ELSE 'reactions.add' END
        WHEN 'unfurl' THEN 'chat.unfurl' WHEN 'open_private_channel' THEN 'conversations.open' ELSE 'chat.postMessage' END] END
    ELSE ARRAY[]::text[] END`;
  const prefix = sql`CASE WHEN ${provider} IN ('github','gitlab') THEN 'forge_outbox:' WHEN ${provider} = 'slack' THEN 'slack_outbox:' ELSE 'outgoing_webhook:' END`;
  const key = {
    accountId: sql`integration_outbox.account_id`,
    system: provider,
    scopeKey: sql`CASE WHEN ${provider} IN ('github','gitlab')
      THEN 'repo:' || ${provider} || ':' || (${coordinates}->>'host') || ':' || (${coordinates}->>'repoId')
      ELSE 'integration:' || regexp_replace(${connection}, '^destination:', '') END`,
    credentialKey: sql`CASE WHEN ${provider} = 'slack' THEN 'slack:' || ${connection}
      WHEN ${provider} = 'outgoing_webhook' THEN 'none'
      WHEN integration_outbox.op='identity_prompt' AND ${coordinates}->'prompt' IS NOT NULL THEN ${coordinates}#>>'{prompt,credentialKey}'
      WHEN ${coordinates}->'authority'->'config'->>'via' = 'pat' THEN 'pat:' || (${coordinates}->'authority'->>'secretId')
      ELSE CASE WHEN ${provider} = 'github' THEN 'app:' ELSE 'gitlab_bot:' END || (${coordinates}->'authority'->'config'->>'integrationId') END`,
    workKind: sql`outbox_op.work_kind`,
  };
  const reconcileOperations = sql`CASE WHEN ${provider} = 'outgoing_webhook' THEN ARRAY['POST']
    WHEN ${provider} IN ('github','gitlab') AND integration_outbox.op='identity_prompt' AND ${coordinates}->'prompt' IS NOT NULL THEN ARRAY['getCommentTarget','findCommentByMarker']
    WHEN ${provider} IN ('github','gitlab') THEN ARRAY['findCommentByMarker']
    WHEN ${provider} = 'slack' THEN ARRAY['auth.test', CASE WHEN integration_outbox.op = 'upload' THEN 'files.info' ELSE 'conversations.replies' END, 'conversations.history']
    ELSE ARRAY[]::text[] END`;
  const operations =
    intent === "send"
      ? sendOperations
      : sql`CASE WHEN integration_outbox.status = 'unconfirmed' THEN ${reconcileOperations} ELSE ${sendOperations} END`;
  // Each provider operation supplies the complete ledger key to a point
  // lookup, rather than filtering every episode of the credential.
  const operationKeys = sql`(SELECT ${prefix} || operation AS work_kind
    FROM unnest(${operations}) AS op(operation)) outbox_op`;
  return { key, operationKeys };
}
export function outboxEnqueueObservationSql(
  intent: "send" | "current" = "send",
): SQL<EnqueueObservation> {
  const { key, operationKeys } = outboxCauseSelection(intent);
  return sql<EnqueueObservation>`jsonb_build_object('causes', coalesce((SELECT jsonb_agg(cause.value)
    FROM ${operationKeys}
    CROSS JOIN LATERAL (SELECT jsonb_build_object(
    'workKind', ${externalFailureCauses.workKind}, 'firstFailedAt', ${externalFailureCauses.firstFailedAt},
    'resetAt', ${externalFailureCauses.resetAt}, 'blocked', coalesce(${externalFailureCauses.blockedAt} IS NOT NULL
      OR ${externalFailureCauses.firstFailedAt} + interval '24 hours' <= statement_timestamp(), false)) AS value
    FROM ${externalFailureCauses} WHERE ${externalCauseKeySeekSql(key)}
    OFFSET 0) cause), '[]'::jsonb),
    'pending', ${externalBlockedWorkSql("integration_outbox", sql`integration_outbox.id`)})`;
}

/** Pure outer-row suppression; no provider registration or credential issuance imports. */
export function outboxExternalSuppressedSql(now?: Date | SQL): SQL<boolean> {
  const { key, operationKeys } = outboxCauseSelection("current");
  const clock =
    now instanceof Date ? sql`${now}::timestamptz` : (now ?? sql`statement_timestamp()`);
  return sql<boolean>`(${externalBlockedWorkSql("integration_outbox", sql`integration_outbox.id`)}
    OR EXISTS (SELECT 1 FROM ${operationKeys} WHERE EXISTS (
      SELECT 1 FROM ${externalFailureCauses} WHERE ${externalCauseKeySeekSql(key)}
      AND (${externalFailureCauses.blockedAt} IS NOT NULL
        OR ${externalFailureCauses.firstFailedAt} + interval '24 hours' <= ${clock})
      OFFSET 0)))`;
}
