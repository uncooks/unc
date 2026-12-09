import { sql } from "drizzle-orm";
import { artifacts } from "@/server/db/schema";

/**
 * Excludes commit rows known only from `commit_artifact_reconcile`
 * (`refData.reconcileRecorded`). A matching monitor observation from the row's
 * own agent and branch clears that marker.
 *
 * The reconcile records commits the branch already carried at the head it
 * walked, so such a row's `createdAt` says when the row was written, not when
 * the work landed. A fast-forward submitted before the reconcile ran is the
 * common case: the reconcile then records the frozen head itself as a new
 * coordinator row. Movement of the assigned ref after a freeze is caught by
 * `invalidateCurrentRepositoryResult` from the repository signals, so every
 * "work landed after the snapshot" read filters these rows out.
 */
export function notReconcileRecordedArtifact() {
  return sql`coalesce((${artifacts.refData}->>'reconcileRecorded')::boolean, false) = false`;
}
