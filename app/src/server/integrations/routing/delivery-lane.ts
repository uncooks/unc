import { sql, type SQL } from "drizzle-orm";
import type { InboxOccurrence } from "./registry";

export type RoutingDeliveryLane = "scalar" | "staged-forge";

/** Match the mode marker even for invalid stored evidence; never fall back to scalar. */
export function isStagedForgeDelivery(inbox: Pick<InboxOccurrence, "accessTarget">) {
  return frozenMode(inbox) === "remote_ingress";
}

export function isMachineDelivery(inbox: Pick<InboxOccurrence, "accessTarget">) {
  return frozenMode(inbox) === "pinned_machine";
}

function frozenMode(inbox: Pick<InboxOccurrence, "accessTarget">) {
  const frozen = inbox.accessTarget.frozen;
  return frozen !== null && typeof frozen === "object" && !Array.isArray(frozen) && frozen.mode;
}

/** Project ownership without filtering the indexed page. Missing mail origins
 * belong to scalar retention cleanup, never the staged worker. */
export function discoveryLaneSql(inboxId: SQL) {
  return sql<RoutingDeliveryLane | null>`CASE (
    SELECT i.access_target#>>'{frozen,mode}' FROM integration_inbox i WHERE i.id = ${inboxId}
  ) WHEN 'remote_ingress' THEN 'staged-forge' WHEN 'pinned_machine' THEN NULL ELSE 'scalar' END`;
}

export function routingDeliveryLaneSql(lane: RoutingDeliveryLane) {
  const staged = sql`EXISTS (
    SELECT 1 FROM integration_inbox i
    WHERE i.id = integration_inbox_deliveries.inbox_id
      AND i.access_target#>>'{frozen,mode}' = 'remote_ingress'
  )`;
  return lane === "staged-forge"
    ? staged
    : sql`(SELECT i.access_target#>>'{frozen,mode}' IN ('remote_ingress','pinned_machine')
        FROM integration_inbox i WHERE i.id=integration_inbox_deliveries.inbox_id) IS NOT TRUE`;
}

export function scalarMailboxSql(deliveryId: SQL = sql`task_input_mailbox.delivery_id`) {
  return sql`NOT EXISTS (
    SELECT 1 FROM integration_inbox_deliveries d
    JOIN integration_inbox i ON i.id = d.inbox_id
    WHERE d.id = ${deliveryId} AND i.access_target#>>'{frozen,mode}' IN ('remote_ingress','pinned_machine')
  )`;
}
