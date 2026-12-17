import { revisionSchema } from "./remote-ingress-contracts";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { integrationReceipts as receipts, integrationInbox as inbox } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { guardedReplay, samePossibleUpdate, type TagRevision } from "./tag-identity";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";

export const SCALAR_GUARD = "forge-scalar-tag-guard:v1";
const guard = z.strictObject({ revision: revisionSchema, until: z.number() });

export async function scalarAmbiguity(tx: Tx, account: string, r: TagRevision) {
  if (!r.scope) return false;
  const rows = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.accountId, account),
        eq(receipts.connectionKey, SCALAR_GUARD),
        eq(receipts.subjectKey, r.base),
        sql`(${receipts.actionResult}->>'until')::numeric>extract(epoch from clock_timestamp())*1000`,
      ),
    );
  return rows.some((row) => guardedReplay(guard.parse(row.actionResult).revision, r));
}

export async function legacyObservation(tx: Tx, account: string, r: TagRevision) {
  const rows = await tx
    .select({ revision: sql<TagRevision>`${inbox.accessTarget}#>'{frozen,legacy,revision}'` })
    .from(inbox)
    .where(
      and(
        eq(inbox.accountId, account),
        eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
        sql`${inbox.accessTarget}#>>'{frozen,legacy,revision,base}'=${r.base}`,
      ),
    );
  return rows.some((row) => {
    const rev = revisionSchema.parse(row.revision);
    return rev.key === r.key || (r.scope && !rev.pushedAt && samePossibleUpdate(rev, r));
  });
}
