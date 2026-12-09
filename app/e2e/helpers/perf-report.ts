import path from "node:path";
import type { TestInfo } from "@playwright/test";

/**
 * Where a perf spec writes its report. `e2e/perf/` holds the committed
 * reference reports, so a run lands there only when its label variable is set.
 * A plain suite run writes to the test's own output directory and leaves the
 * tracked files alone.
 */
export function perfReportDir(testInfo: TestInfo, explicitLabel: string | undefined): string {
  return explicitLabel ? path.join(testInfo.project.testDir, "perf") : testInfo.outputPath();
}
