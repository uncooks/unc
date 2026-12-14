import { deriveCiState } from "@/lib/ci-status";
import type { StatusMark } from "@/lib/status-tone";
import type { ArtifactRefData } from "@/server/db/json-types";

export interface PrStatus {
  mark: StatusMark;
  label: string;
  errorLines: string[];
}

/**
 * A PR's dot, in the app-wide mark vocabulary. The sidebar PR row and the
 * Result panel's code item both render it.
 *
 * Two readings differ from a naive one. **CI in progress pulses green** rather
 * than sitting gray: it is the same machine-in-flight state the task dot shows
 * for `activity: ci`, and the two must not disagree about the same checks.
 * **Passing checks are solid green; only a merged PR goes pale.** Pale is the
 * finished tone, and an open PR is not finished however green its build is:
 * merging is the thing that ends it. Solid green says the same as an approved
 * plan or a passed code review: affirmative, and the work continues.
 */
export function derivePrStatus(
  refData: ArtifactRefData,
  prEventStatus: "merged" | "closed" | undefined,
): PrStatus | undefined {
  if (prEventStatus === "merged") return { mark: "green-pale", label: "PR merged", errorLines: [] };
  if (prEventStatus === "closed") return { mark: "gray", label: "PR closed", errorLines: [] };

  const { hasCiData, hasFailure, hasRunning, errorLines } = deriveCiState(refData);

  if (hasFailure) return { mark: "red", label: "CI / merge issues", errorLines };
  if (hasRunning) return { mark: "green-pulse", label: "CI in progress", errorLines: [] };
  if (hasCiData) return { mark: "green", label: "All checks passing", errorLines: [] };
  return undefined;
}
