import type { OutboxRow } from "../routing/registry";

const PREFIX = "external_operation:";
const operationKey = /^[a-z][a-z0-9_]*:[A-Za-z][A-Za-z0-9_.]*$/;

/** Retry provenance is a declared operation, never provider-owned diagnostics. */
export function externalOutboxRetryError(workKind: string, firstFailedAt?: Date): string {
  if (!operationKey.test(workKind)) throw new Error("Invalid external outbox operation");
  return PREFIX + workKind + (firstFailedAt ? `@${firstFailedAt.getTime()}` : "");
}
export function externalOutboxRetryOperation(code: string | null): string | null {
  if (!code?.startsWith(PREFIX)) return null;
  const [workKind, clock, ...extra] = code.slice(PREFIX.length).split("@");
  if (!workKind || !operationKey.test(workKind) || extra.length) return null;
  if (
    clock !== undefined &&
    (!/^\d{1,15}$/.test(clock) || !Number.isFinite(new Date(Number(clock)).getTime()))
  )
    return null;
  return workKind;
}

/** A row budget can span prerequisites; only its attributed operation can seed a cause. */
export function outboxOperationFirstFailedAt(
  row: OutboxRow,
  workKind: string,
  intent: "send" | "reconcile" = row.status === "unconfirmed" ? "reconcile" : "send",
  firstFailedAt = intent === "send" ? row.retryFirstFailedAt : row.reconcileFirstFailedAt,
): Date | null {
  const code = intent === "send" ? row.lastErrorCode : row.reconcileLastErrorCode;
  if (!firstFailedAt || externalOutboxRetryOperation(code) !== workKind) return null;
  const clock = code?.split("@")[1];
  return clock === undefined ? firstFailedAt : new Date(Number(clock));
}
