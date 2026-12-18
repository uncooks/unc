import { lockRecoveryReceipt } from "../webhook-deliveries";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { forgeDueAdmission } from "../forge-retry";
import type { AppDb } from "@/server/db/client";
import { externalFailureReport, type ExternalAdmission } from "@/server/external-failure";
import { GitProviderError } from "../errors";
import { getForgeTokenMinter, type ForgeTokenMinter } from "../forge-token-minter";
import type {
  RedeliveryResult,
  WebhookRecoveryRow,
  WebhookRedeliverer,
} from "../webhook-delivery-recovery";

/** One run's budget for paging the App's delivery log and requesting redeliveries. */
export const APP_HOOK_REDELIVERY_BUDGET_MS = 60_000;
/** Paging stops once a page is older than the oldest receipt minus this slack. */
export const APP_HOOK_LOG_SLACK_MS = 5 * 60_000;

/**
 * Redeliverer through GitHub's App hook delivery log: page newest first, match
 * receipts by GUID, then `POST /app/hook/deliveries/{id}/attempts` for each
 * match. Register it only for a receipt scope whose payload carries the
 * effect. Installation-scope registration filters to routed project events.
 * Lifecycle reconciles read GitHub's state through the pending generation.
 */
export function createAppHookRedeliverer(
  deps: { minter?: ForgeTokenMinter; budgetMs?: number; db?: AppDb } = {},
): WebhookRedeliverer {
  // Admit at the physical send, including every page and clock-skew retry.
  const gateFor = async (
    db: AppDb,
    row: WebhookRecoveryRow,
    op: "getDelivery" | "redeliver",
    send: () => void,
  ) => {
    const path = { slow: false };
    const gate = await forgeDueAdmission(
      db,
      "webhook_deliveries",
      row.id,
      undefined,
      op,
      undefined,
      {
        leaseToken: row.recoveryClaimToken,
        onSlowPath: () => {
          path.slow = true;
        },
      },
    );
    if (!gate || gate.blocked || gate.pendingUnblock) return gate;
    // The healthy observation includes the live binding and claim. Cause admission
    // can wait after that observation, even if a concurrent clear makes it healthy.
    if (path.slow) {
      await db.transaction(async (tx) => {
        if (!(await lockRecoveryReceipt(tx, row)))
          throw new ExternalAdmissionSupersededError("owner");
        send();
      });
    } else send();
    return gate;
  };
  const db = deps.db;
  const runGroup = async (
    rows: readonly WebhookRecoveryRow[],
    minter: ForgeTokenMinter,
    signal: AbortSignal,
  ) => {
    const results = new Map<string, RedeliveryResult>();
    const pageAdmission: { gate: ExternalAdmission | null } = { gate: null };
    if (!rows.length) return results;
    let reader = 0;
    const byGuid = new Map<string, WebhookRecoveryRow>(rows.map((row) => [row.deliveryId, row]));
    const matched = new Map<string, number>();
    const oldest = Math.min(...rows.map((row) => row.createdAt.getTime()));
    const cutoff = oldest - APP_HOOK_LOG_SLACK_MS;
    try {
      let cursor: string | null = null;
      for (;;) {
        const page = await minter.listAppHookDeliveries(
          cursor,
          signal,
          db
            ? async (send) => {
                pageAdmission.gate = null;
                // A webhook may take over one row while other receipts still need this page.
                for (let candidate = rows[reader]; candidate; candidate = rows[++reader]) {
                  try {
                    pageAdmission.gate = await gateFor(db, candidate, "getDelivery", send);
                    break;
                  } catch (error) {
                    if (
                      !(error instanceof ExternalAdmissionSupersededError) ||
                      error.reason !== "owner"
                    )
                      throw error;
                  }
                }
                if (
                  !pageAdmission.gate ||
                  pageAdmission.gate.blocked ||
                  pageAdmission.gate.pendingUnblock
                )
                  throw new GitProviderError("Delivery log admission refused", 403, "forbidden");
              }
            : undefined,
        );
        let pageOldest = Number.POSITIVE_INFINITY;
        for (const delivery of page.deliveries) {
          if (byGuid.has(delivery.guid) && !matched.has(delivery.guid)) {
            matched.set(delivery.guid, delivery.id);
          }
          const at = Date.parse(delivery.delivered_at);
          if (Number.isFinite(at)) pageOldest = Math.min(pageOldest, at);
        }
        if (matched.size === byGuid.size || pageOldest < cutoff || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
    } catch (error) {
      console.warn("[github-app] hook delivery listing failed", {
        error: error instanceof Error ? error.name : "error",
      });
      for (const row of rows) {
        const gate = pageAdmission.gate;
        results.set(
          row.id,
          gate && error instanceof Error
            ? { result: "error", external: externalFailureReport(gate, error) }
            : "error",
        );
      }
      return results;
    }
    for (const row of rows) {
      const hookId = matched.get(row.deliveryId);
      if (hookId === undefined) {
        const gate = pageAdmission.gate;
        results.set(
          row.id,
          gate ? { result: "unmatched", externalSuccesses: [gate] } : "unmatched",
        );
        continue;
      }
      const post: { gate: ExternalAdmission | null } = { gate: null };
      try {
        await minter.redeliverAppHookDelivery(
          hookId,
          signal,
          db
            ? async (send) => {
                post.gate = null;
                post.gate = await gateFor(db, row, "redeliver", send);
                if (!post.gate || post.gate.blocked || post.gate.pendingUnblock)
                  throw new GitProviderError("Redelivery admission refused", 403, "forbidden");
              }
            : undefined,
        );
        const gate = post.gate;
        results.set(
          row.id,
          gate
            ? {
                result: "requested",
                externalSuccesses: [...(pageAdmission.gate ? [pageAdmission.gate] : []), gate],
              }
            : "requested",
        );
      } catch (error) {
        const gate = post.gate;
        console.warn("[github-app] hook redelivery failed", {
          deliveryId: row.deliveryId,
          error: error instanceof Error ? error.name : "error",
        });
        results.set(
          row.id,
          gate && error instanceof Error
            ? {
                result: "error",
                external: externalFailureReport(gate, error),
                externalSuccesses: pageAdmission.gate ? [pageAdmission.gate] : [],
              }
            : "error",
        );
      }
    }
    return results;
  };
  return async (rows) => {
    const minter = deps.minter ?? getForgeTokenMinter();
    const signal = AbortSignal.timeout(deps.budgetMs ?? APP_HOOK_REDELIVERY_BUDGET_MS);
    // A page has one installation-scoped cause, regardless of the receipt count.
    const groups = new Map<string | null, WebhookRecoveryRow[]>();
    for (const row of rows) {
      const group = groups.get(row.installationId) ?? [];
      group.push(row);
      groups.set(row.installationId, group);
    }
    const results = new Map<string, RedeliveryResult>();
    for (const group of groups.values())
      for (const [id, result] of await runGroup(group, minter, signal)) results.set(id, result);
    return results;
  };
}
