import { and, eq, sql } from "drizzle-orm";
import { taskHandoffs } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { authorizeRecordedHandoff, lockRecordedHandoffAuthority } from "./handoff-authority";
import type { AuthenticatedHandoffReturn } from "./handoff-return-contract";

export class HandoffReturnDeferred extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "HandoffReturnDeferred";
  }
}

/** The authority prefix is intentionally separate from the task/claim owner validation. */
export async function prelockHandoffReturn(tx: Tx, evidence: AuthenticatedHandoffReturn) {
  const [row] = await tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, evidence.handoffId));
  if (!row) throw new HandoffReturnDeferred("handoff_missing");
  await lockRecordedHandoffAuthority(tx, row);
}

/** Called under the canonical source task lock, before any reopen or content-bearing insert. */
export async function validateHandoffReturnEvidence(
  tx: Tx,
  sourceTaskId: string,
  evidence: AuthenticatedHandoffReturn,
  allowReopenUsed = false,
) {
  const [row] = await tx
    .select()
    .from(taskHandoffs)
    .where(
      and(
        eq(taskHandoffs.id, evidence.handoffId),
        eq(taskHandoffs.sourceTaskIdentity, sourceTaskId),
        eq(taskHandoffs.coordinatorClaimToken, evidence.claimToken),
        eq(taskHandoffs.terminalTransitionId, evidence.terminalTransitionId),
        sql`${taskHandoffs.coordinatorClaimUntil} > clock_timestamp()`,
      ),
    )
    .for("update");
  if (
    !row ||
    row.terminalResult?.attemptId !== evidence.resultAttemptId ||
    !["admitted", "removed_before_consumption"].includes(row.returnState ?? "") ||
    (!allowReopenUsed && row.reopenEventId !== null) ||
    row.coordinatorExemption !== null
  )
    throw new HandoffReturnDeferred("handoff_return_claim_changed");
  await authorizeRecordedHandoff(tx, row);
  return row;
}
