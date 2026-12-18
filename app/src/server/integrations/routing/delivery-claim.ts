import { inArray, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { compiledSql } from "@/server/db/compiled-sql";
import { compiledClockArg } from "@/server/db/clock-arg";
import { integrationInbox as inbox, integrationInboxDeliveries as d } from "@/server/db/schema";
import {
  joinedDeliveryNotHeldSql,
  routingRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  DUE_WORK_LEASE_MS,
  DueClaim,
  effectiveDueReadySql,
  type DueClaimPollOptions,
} from "@/server/scheduler/due-work";
import { integrationDeliveryColumns } from "@/server/scheduler/due-work-columns";
import type { RoutingDeliveryLane } from "./delivery-lane";
import { deliveryCauseMatchesSql, inboundDeliveryHasBlockedWorkSql } from "./external-failure-sql";
import type { InboxDelivery } from "./registry";

function runnable(lane?: RoutingDeliveryLane, now?: Date | SQL) {
  return sql`${inArray(d.status, ["pending", "held", "awaiting_decision", "awaiting_identity"])}
    AND ${d.retryGaveUpAt} IS NULL
    AND ${lane ? joinedDeliveryNotHeldSql(lane, now) : routingRuntimeNotHeldSql("integration_inbox_deliveries", now)}`;
}

const unlinked = () => sql`NOT ${inboundDeliveryHasBlockedWorkSql(sql`${d.id}`)}`;
export const runnableDeliverySql = () => sql`${runnable()} AND ${unlinked()}`;

function laneJoin(lane: RoutingDeliveryLane) {
  const mode = sql`${inbox.accessTarget}#>>'{frozen,mode}'`;
  // Allow the planner to start with sparse remote ingress. For the ordinary
  // lane, pin one keyed inbox seek even on small heaps.
  if (lane === "staged-forge")
    return sql`JOIN ${inbox} ON ${inbox.id} = ${d.inboxId} AND ${mode} = 'remote_ingress'`;
  return sql`JOIN LATERAL (
    SELECT * FROM ${inbox} WHERE ${inbox.id} >= ${d.inboxId} ORDER BY ${inbox.id} LIMIT 1
  ) AS integration_inbox ON ${inbox.id} = ${d.inboxId}
    AND (${mode} IN ('remote_ingress','pinned_machine')) IS NOT TRUE`;
}

const deliveryClaim = compiledSql<
  { lane: RoutingDeliveryLane; injected: boolean },
  { at: Date; token: string; limit: number; leaseSecs: number; clock: Date }
>(
  "routing delivery claim",
  ({ lane, injected }, args) => {
    const now = sql`${args.at}::timestamptz`;
    const due = effectiveDueReadySql(
      {
        due: d.dueAt,
        claimToken: d.claimToken,
        retryNotBefore: d.retryNotBefore,
        retryGaveUpAt: d.retryGaveUpAt,
      },
      now,
    );
    const expired = sql`(${d.claimUntil} IS NOT NULL AND ${d.claimUntil} < ${now})`;
    // Both arms share one inbox lookup. Correlate the ledger probes to
    // the joined pair, so foreign work never enters suppression or the sort.
    return sql`WITH eligible AS MATERIALIZED (
      SELECT ${d}.ctid AS tid, ${d.id} AS id, ${d.dueAt} AS original_due,
        ${expired} AS expired, policy.suppressed
      FROM ${d} ${laneJoin(lane)}
      CROSS JOIN LATERAL (
        SELECT ${deliveryCauseMatchesSql()} AS suppressed WHERE ${unlinked()} OFFSET 0
      ) policy
      WHERE (${due} OR ${expired}) AND ${runnable(lane, injected ? compiledClockArg(args.clock) : undefined)}
      ORDER BY original_due NULLS FIRST, id
    ), external_slow AS MATERIALIZED (
      SELECT id, original_due FROM eligible WHERE suppressed IS TRUE
      ORDER BY original_due NULLS FIRST, id LIMIT ${args.limit}
    ), candidates AS MATERIALIZED (
      SELECT e.* FROM eligible e CROSS JOIN LATERAL (
        SELECT ctid FROM ${d} AS locked_owner WHERE locked_owner.id = e.id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) locked WHERE e.suppressed IS FALSE AND locked.ctid = e.tid
      ORDER BY e.original_due NULLS FIRST, e.id LIMIT ${args.limit}
    ), claimed AS (
      UPDATE ${d} SET claim_token = ${args.token},
        claim_until = ${now} + make_interval(secs => ${args.leaseSecs}), due_at = NULL
      WHERE ${d}.ctid = ANY(ARRAY(SELECT tid FROM candidates)) RETURNING ${d.id} AS id
    ) SELECT candidates.id, candidates.expired, true AS external_observation,
      false AS external_settlement, false AS owners_closed, original_due FROM candidates JOIN claimed USING(id)
      UNION ALL SELECT id, false, true, true, false, original_due FROM external_slow
      ORDER BY original_due NULLS FIRST, id`;
  },
  ({ lane, injected }) => `${lane}:${injected}`,
);

/** The direct-range scheduler protocol with lane selection inside the join. */
function defineDeliveryClaim() {
  return class DeliveryClaim extends DueClaim<typeof d> {
    constructor(
      name: string,
      private readonly lane: RoutingDeliveryLane,
      externalSettlement: (db: AppDbOrTx, row: InboxDelivery) => Promise<void>,
    ) {
      super({ ...integrationDeliveryColumns, name, externalSettlement, directRangeClaim: true });
    }
    override query(db: AppDbOrTx, options: DueClaimPollOptions & { at: Date }) {
      return deliveryClaim(
        db,
        { lane: this.lane, injected: options.now !== undefined },
        {
          at: options.at,
          clock: options.now,
          token: ulid(),
          limit: options.limit,
          leaseSecs: (options.leaseMs ?? DUE_WORK_LEASE_MS) / 1000,
        },
      );
    }
    override planCases(options: { limit?: number; leaseMs?: number } = {}) {
      return super.planCases(options).map((item) =>
        item.key.endsWith(":claim")
          ? {
              ...item,
              build: (db: AppDbOrTx) =>
                this.query(db, {
                  at: new Date(),
                  limit: options.limit ?? 4,
                  leaseMs: options.leaseMs,
                }),
            }
          : item,
      );
    }
  };
}
let claimType: ReturnType<typeof defineDeliveryClaim> | undefined;
// The scheduler imports routing through the settlement registry. Resolve
// the base class only when a job is constructed, after module initialization.
export function deliveryClaimClass() {
  return (claimType ??= defineDeliveryClaim());
}
