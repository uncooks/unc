"use client";

import { useSyncExternalStore } from "react";
import { planDecisionStatus } from "@/lib/plan-decision-status";

export function usePlanDecisionOutcomes() {
  return useSyncExternalStore(
    planDecisionStatus.subscribe,
    planDecisionStatus.getSnapshot,
    planDecisionStatus.getServerSnapshot,
  );
}
