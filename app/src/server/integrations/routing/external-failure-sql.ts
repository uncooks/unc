import { sql, type SQL } from "drizzle-orm";
import {
  externalFailureBlockedWork,
  externalFailureCauses,
  integrationInbox,
  integrationInboxDeliveries as deliveries,
} from "@/server/db/schema";
import type { RoutingDeliveryLane } from "./delivery-lane";
import type { ExternalCauseKey } from "@/server/external-failure/types";

// Keep SQL construction independent of routing and settlement: claim predicates are built at import time.
export interface InboundFailureObservation {
  causes: (ExternalCauseKey & {
    id: string;
    firstFailedAt: string | null;
    blocked: boolean;
    errorClass: string | null;
  })[];
  pending: boolean;
}
/** Each operation has its own exact cause key. Keep these probes correlated so
 * PostgreSQL cannot turn candidate-local suppression into a scan of the ledger. */
function inboundCauseProbes(prepared: SQL | boolean) {
  const frozen = sql`(${integrationInbox.accessTarget}->'frozen')`;
  const common = sql`NOT ${prepared} AND ${integrationInbox.eventClass} NOT IN
    ('provider_state_fact', 'input_mutation', 'capability_press')
    AND coalesce(${integrationInbox.envelope}->>'ignoredReason', '') = ''`;
  return [
    {
      where: sql`${common} AND ${integrationInbox.provider} = 'slack'
        AND ${integrationInbox.eventType} <> 'slack.identity_link'`,
      key: {
        system: "slack",
        scopeKey: sql`'integration:' || ${integrationInbox.connectionKey}`,
        credentialKey: sql`'slack:' || ${integrationInbox.connectionKey}`,
        workKind: "slack_inbound_enrichment:conversations.replies",
      },
    },
    {
      where: sql`${common} AND ${integrationInbox.provider} IN ('github', 'gitlab')
      AND ${integrationInbox.eventType} <> 'gitlab.review.submitted'
      AND (coalesce((${integrationInbox.actor}->>'isBot')::boolean, false) = false
        OR coalesce((${integrationInbox.actor}->>'machine')::boolean, false))
      AND ${integrationInbox.payload}->>'kind' = 'pr'
      AND (${frozen}->>'mode') IS NULL
      AND ${frozen}->>'accountId' = ${integrationInbox.accountId}::text
      AND ${frozen}->>'provider' = ${integrationInbox.provider}
      AND ${integrationInbox.connectionKey} = CASE WHEN ${frozen}->'config'->>'via' = 'pat'
        THEN 'pat:' || (${frozen}->'config'->>'projectId')
        ELSE CASE WHEN ${integrationInbox.provider} = 'github' THEN 'github_app:' ELSE 'gitlab_bot:' END
          || (${frozen}->'config'->>'integrationId') END`,
      key: {
        system: sql`${integrationInbox.provider}`,
        scopeKey: sql`'repo:' || ${integrationInbox.provider} || ':' ||
          (${frozen}->'repository'->>'host') || ':' || (${frozen}->'repository'->>'id')`,
        credentialKey: sql`CASE WHEN ${frozen}->'config'->>'via' = 'pat'
          THEN 'pat:' || coalesce(${frozen}->>'secretId', 'none')
          ELSE CASE WHEN ${integrationInbox.provider} = 'github' THEN 'app:' ELSE 'gitlab_bot:' END
            || (${frozen}->'config'->>'integrationId') END`,
        workKind: "forge_inbound_pr_read:getPullRequestTarget",
      },
    },
  ];
}
const inboundCauseExhausted = sql`${externalFailureCauses.blockedAt} IS NOT NULL OR
  ${externalFailureCauses.firstFailedAt} + interval '24 hours' <= statement_timestamp()`;
/** Find the successor at the full ordered key, then require equality. LIMIT
 * belongs inside the equality check so the seek is costed as one ordered read
 * even when the complete ledger would be cheap enough for a sequential scan. */
function inboundCauseProbe(
  { key, where }: ReturnType<typeof inboundCauseProbes>[number],
  selection: SQL,
  blockedOnly = false,
): SQL {
  const cause = externalFailureCauses;
  const stored = sql`coalesce(${cause.accountId}::text, ''), ${cause.system}, ${cause.scopeKey},
    ${cause.workKind}, ${cause.credentialKey}`;
  const sought = sql`coalesce(${integrationInbox.accountId}::text, ''), ${key.system}::text,
    ${key.scopeKey}::text, ${key.workKind}::text, ${key.credentialKey}::text`;
  return sql`SELECT ${selection} FROM (
    SELECT * FROM ${cause} WHERE (${stored}) >= (${sought})
    ORDER BY ${stored} LIMIT 1
  ) AS external_failure_causes
  WHERE ${where} AND (${stored}) = (${sought})
    AND ${cause.accountId} = ${integrationInbox.accountId}
    ${blockedOnly ? sql`AND (${inboundCauseExhausted})` : sql``}`;
}
export function inboundDeliveryHasBlockedWorkSql(deliveryId: SQL | string): SQL<boolean> {
  const links = externalFailureBlockedWork;
  const kind = sql`'integration_inbox_deliveries'::text`;
  const owner = sql`(${deliveryId})::text`;
  // Cost the entire seek as a correlated bound, not as a literal work-kind
  // histogram step that can overprice an index probe on a small ledger.
  const soughtKind = sql`CASE WHEN ${owner} IS NOT NULL THEN ${kind} END`;
  return sql<boolean>`EXISTS (SELECT 1 FROM (
    SELECT ${links.workKind}, ${links.workId} FROM ${links}
    WHERE (${links.workKind}, ${links.workId}) >= (${soughtKind}, ${owner})
    ORDER BY ${links.workKind}, ${links.workId} LIMIT 1
  ) AS witness WHERE witness.work_kind = ${kind} AND witness.work_id = ${owner})`;
}
/** Folded observation only: this is not a cached pre-I/O admission. */
export function inboundFailureObservationSql(
  deliveryId: SQL | string,
  prepared: SQL | boolean,
): SQL<InboundFailureObservation> {
  const cause = sql`jsonb_build_object('id', ${externalFailureCauses.id},
    'accountId', ${externalFailureCauses.accountId}, 'system', ${externalFailureCauses.system},
    'scopeKey', ${externalFailureCauses.scopeKey}, 'credentialKey', ${externalFailureCauses.credentialKey},
    'workKind', ${externalFailureCauses.workKind}, 'firstFailedAt', ${externalFailureCauses.firstFailedAt},
    'errorClass', ${externalFailureCauses.errorClass}, 'blocked', coalesce((${inboundCauseExhausted}), false))`;
  const probes = inboundCauseProbes(prepared).map((probe) =>
    inboundCauseProbe(probe, sql`${cause} AS observation`),
  );
  return sql<InboundFailureObservation>`jsonb_build_object('causes',
    coalesce((SELECT jsonb_agg(observation) FROM (${sql.join(probes, sql` UNION ALL `)})
      AS inbound_cause), '[]'::jsonb),
    'pending', ${inboundDeliveryHasBlockedWorkSql(deliveryId)})`;
}
function deliveryCauseMatchesSql() {
  const probes = inboundCauseProbes(sql`${deliveries.preparedOccurrence} IS NOT NULL`).map(
    (probe) => sql`EXISTS (${inboundCauseProbe(probe, sql`1`, true)})`,
  );
  return sql`(${sql.join(probes, sql` OR `)})`;
}
export function inboundDeliveryCauseSuppressedSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${integrationInbox}
    WHERE ${integrationInbox.id} = ${deliveries.inboxId}
      AND ${deliveryCauseMatchesSql()} OFFSET 0)`;
}

/** Direct-range claims require IS TRUE for settlement and IS FALSE for a lease.
 * A foreign inbox returns NULL (neither arm), sharing the suppression lookup. */
export function deliveryClaimSuppressionSql(lane: RoutingDeliveryLane): SQL<boolean | null> {
  const mode = sql`${integrationInbox.accessTarget}#>>'{frozen,mode}'`;
  const eligible =
    lane === "staged-forge"
      ? sql`${mode} = 'remote_ingress'`
      : sql`(${mode} IN ('remote_ingress','pinned_machine')) IS NOT TRUE`;
  // Seek the first ID at the lower bound before requiring equality, as in
  // inboundCauseProbe. A scalar subquery otherwise scans small heaps per row.
  return sql<boolean | null>`(SELECT ${deliveryCauseMatchesSql()} FROM (
      SELECT * FROM ${integrationInbox} WHERE ${integrationInbox.id} >= ${deliveries.inboxId}
      ORDER BY ${integrationInbox.id} LIMIT 1
    ) AS integration_inbox
    WHERE ${integrationInbox.id} = ${deliveries.inboxId} AND ${eligible})`;
}
export function inboundDeliverySuppressedSql(): SQL<boolean> {
  return sql<boolean>`(${inboundDeliveryHasBlockedWorkSql(sql`${deliveries.id}`)} OR
    ${inboundDeliveryCauseSuppressedSql()})`;
}
