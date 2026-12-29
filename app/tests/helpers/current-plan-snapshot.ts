import type { AppDb } from "@/server/db/client";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import {
  installExactCurrentPlanSnapshotTx,
  type ExactCurrentPlanSnapshotInput,
} from "@/server/task-state/plan-cycle";

export async function installExactCurrentPlanSnapshot(
  db: AppDb,
  input: ExactCurrentPlanSnapshotInput,
): Promise<void> {
  await withNotificationPublicationTransaction(db, (tx) =>
    installExactCurrentPlanSnapshotTx(tx, input),
  );
}
