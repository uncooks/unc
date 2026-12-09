import type { SQL } from "drizzle-orm";
import type { DueRowColumns } from "./due-work";

type DueExternalPolicySql = Pick<DueRowColumns, "externalObservation" | "externalSuppressed">;
type DueExternalSettlement = NonNullable<DueRowColumns["externalSettlement"]>;
/** Ordered by severity: clear, observed failure, suppressed. */
export type DueExternalClaimState = 0 | 1 | 2;

/** SQL builders separate from the runtime callback: settlement lookup builds no SQL. */
export interface DueExternalPolicyEntry {
  sql: (now?: Date | SQL) => DueExternalPolicySql;
  claimState?: (now?: Date | SQL) => SQL<DueExternalClaimState>;
  externalSettlement?: DueExternalSettlement;
}

function policies(): Map<string, DueExternalPolicyEntry> {
  const state = globalThis as typeof globalThis & {
    __unc_dueExternalPolicies?: Map<string, DueExternalPolicyEntry>;
  };
  return (state.__unc_dueExternalPolicies ??= new Map<string, DueExternalPolicyEntry>());
}
/** Registration is safe during cyclic evaluation: no schema, driver or operation imports. */
export function registerDueExternalPolicy(
  table: string,
  dueColumn: string,
  policy: DueExternalPolicyEntry,
): void {
  policies().set(`${table}:${dueColumn}`, policy);
}
export function dueExternalPolicySql(
  table: string,
  dueColumn: string,
  now?: Date | SQL,
): DueExternalPolicySql | undefined {
  return policies().get(`${table}:${dueColumn}`)?.sql(now);
}
export function dueExternalSettlement(
  table: string,
  dueColumn: string,
): DueExternalSettlement | undefined {
  return policies().get(`${table}:${dueColumn}`)?.externalSettlement;
}
export function dueExternalClaimStateSql(
  table: string,
  dueColumn: string,
  now?: Date | SQL,
): SQL<DueExternalClaimState> | undefined {
  return policies().get(`${table}:${dueColumn}`)?.claimState?.(now);
}
