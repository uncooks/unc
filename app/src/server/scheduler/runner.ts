import { maintenanceMode } from "@/server/runtime/maintenance";
import { registerSchedulerDueWorkJobs } from "./due-work-jobs";
import { startSchedulerWorker } from "./worker";
import { startDueWorkRunner } from "./due-work";
import { maintainSessionExports } from "@/server/engine/session-export-maintenance";
import { startExportSpoolSweeper } from "@/server/engine/session-export-spool";
import { setExportMaintenanceHook } from "@/server/storage/maintenance";
import { getDb } from "@/server/db/client";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";

/** Runtime passes and independent DB due jobs start on every replica. */
export function startScheduler(): { stop: () => Promise<void> } {
  if (maintenanceMode()) return { stop: () => Promise.resolve() };
  const db = getDb();
  const worker = startSchedulerWorker(db, {
    onRetry(error, runtimeId) {
      console.warn(
        `[scheduler] runtime ${runtimeId}: ${sanitizeEffectDiagnostic(error, { expectedContention: true })}`,
      );
    },
    onError: (error, runtimeId) => {
      console.error(`[scheduler] runtime ${runtimeId}: ${sanitizeEffectDiagnostic(error)}`);
    },
  });
  setExportMaintenanceHook(maintainSessionExports);
  startExportSpoolSweeper();
  registerSchedulerDueWorkJobs(db);
  const dueWork = startDueWorkRunner(db, {
    onRetry: (name, error) => {
      console.warn(
        `[due-work] ${name}: ${sanitizeEffectDiagnostic(error, { expectedContention: true })}`,
      );
    },
    onError: (name, error) => {
      console.error(`[due-work] ${name}: ${sanitizeEffectDiagnostic(error)}`);
    },
  });
  return {
    async stop() {
      await Promise.all([worker.stop(), dueWork.stop()]);
    },
  };
}
