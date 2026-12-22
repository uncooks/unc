import type { PlanCase } from "./due-work";

export const runtimePlanCases: PlanCase[] = [];

/**
 * Runtime-pass probes share the independent-job plan catalog.
 * @public
 */
export function registerRuntimePlanCase(
  key: string,
  build: PlanCase["build"],
  selectiveOn: PlanCase["selectiveOn"] = [],
): void {
  runtimePlanCases.push({ key, build, selectiveOn });
}
