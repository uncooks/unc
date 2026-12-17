import { stagedPrompt } from "./forge-lane";
import { asc, eq, getColumns, inArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { integrationOutbox, slackDmChooserProjections } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";

export function outboxHasLiveLeaseSql(
  now: SQL,
  row: Record<
    "claimExpiresAt" | "reconcileClaimExpiresAt" | "providerDispatchLeaseUntil",
    SQLWrapper
  > = integrationOutbox,
): SQL {
  return sql`COALESCE(GREATEST(${row.claimExpiresAt},
    ${row.reconcileClaimExpiresAt}, ${row.providerDispatchLeaseUntil}) >= ${now}, false)`;
}

/**
 * Settle the dependency edges and checkpoint chooser witnesses before an
 * explicit or cascading delete. Callers with routing owners lock them first;
 * this function does not acquire routing locks. A false return makes no changes.
 */
export async function expireOutboxOps(
  tx: Tx,
  opIds: readonly string[],
  now: SQL,
): Promise<boolean> {
  const ids = [...new Set(opIds)];
  if (!ids.length) return true;
  const row = integrationOutbox;
  const readOp = () =>
    tx
      .select({
        ...getColumns(row),
        leased: outboxHasLiveLeaseSql(now).mapWith(Boolean),
      })
      .from(row);
  const roots = await readOp()
    .where(inArray(row.id, ids))
    .orderBy(asc(row.id))
    .for("update", { skipLocked: true });
  if (
    roots.length !== ids.length ||
    roots.some(
      (root) =>
        root.leased ||
        (stagedPrompt(root) && root.status !== "sent" && root.status !== "superseded"),
    )
  )
    return false;
  // The root locks fence the FK key-share checks for new dependent rows.
  const dependentQuery = () => readOp().where(inArray(row.dependsOnOpId, ids)).orderBy(asc(row.id));
  const expectedChildren = await dependentQuery();
  const children = await dependentQuery().for("update", { skipLocked: true });
  if (children.length !== expectedChildren.length || children.some((child) => child.leased))
    return false;

  const chooser = slackDmChooserProjections;
  const projectionQuery = () =>
    tx
      .select()
      .from(chooser)
      .where(
        or(
          inArray(chooser.createOpId, ids),
          inArray(chooser.lastOpId, ids),
          inArray(chooser.quoteCreateOpId, ids),
          inArray(chooser.quoteLastOpId, ids),
        ),
      )
      .orderBy(asc(chooser.id));
  const expectedProjections = await projectionQuery();
  const projections = await projectionQuery().for("update", { skipLocked: true });
  if (projections.length !== expectedProjections.length) return false;

  const byId = new Map(roots.map((root) => [root.id, root]));
  for (const projection of projections) {
    const create = byId.get(projection.createOpId ?? "");
    const quote = byId.get(projection.quoteCreateOpId ?? "");
    const sentCreate = create?.status === "sent" ? create : undefined;
    const sentQuote = quote?.status === "sent" ? quote : undefined;
    if (!sentCreate && !sentQuote) continue;
    const { channel, thread_ts: thread } = sentQuote?.destination.coordinates ?? {};
    await tx
      .update(chooser)
      .set({
        ...(sentCreate
          ? {
              createMarker: projection.createMarker ?? sentCreate.marker,
              createTs: projection.createTs ?? sentCreate.providerMessageId,
            }
          : {}),
        ...(sentQuote
          ? {
              quoteCreateMarker: projection.quoteCreateMarker ?? sentQuote.marker,
              quoteCreateTs: projection.quoteCreateTs ?? sentQuote.providerMessageId,
              quoteChannelId:
                projection.quoteChannelId ?? (typeof channel === "string" ? channel : null),
              quoteThreadTs:
                projection.quoteThreadTs ?? (typeof thread === "string" ? thread : null),
            }
          : {}),
      })
      .where(eq(chooser.id, projection.id));
  }
  for (const child of children) {
    const root = byId.get(child.dependsOnOpId ?? "");
    if (!root) continue;
    const terminal =
      child.status === "sent" ||
      child.status === "failed" ||
      child.status === "superseded" ||
      child.resolution === "dismissed" ||
      byId.has(child.id);
    await tx
      .update(row)
      .set({
        dependsOnOpId: null,
        ...(!terminal && (root.status !== "sent" || root.resolution === "dismissed")
          ? ({
              status: "failed",
              lastErrorCode: "root_failed",
              claimToken: null,
              claimExpiresAt: null,
              reconcileClaimToken: null,
              reconcileClaimExpiresAt: null,
              dueAt: null,
              reconcileDueAt: null,
              updatedAt: dbNow(),
            } as const)
          : {}),
      })
      .where(eq(row.id, child.id));
  }
  return true;
}
