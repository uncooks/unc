export interface DeliveryRepairOperation {
  status: "pending" | "sending" | "sent" | "failed" | "unconfirmed" | "superseded";
  resolution: "dismissed" | "resent" | null;
  actions: { retry: boolean; checkIfSent: boolean; resend: boolean; dismiss: boolean };
}
export type DeliveryRepairAction = keyof DeliveryRepairOperation["actions"];

/** Both the server action flags and the current row state must allow a repair. */
export function deliveryRepairActions(
  operation: DeliveryRepairOperation,
  canManage: boolean,
): DeliveryRepairAction[] {
  if (!canManage || operation.resolution === "dismissed") return [];
  if (operation.status === "failed")
    return (["retry", "dismiss"] as const).filter((action) => operation.actions[action]);
  if (operation.status === "unconfirmed")
    return (["retry", "checkIfSent", "resend", "dismiss"] as const).filter(
      (action) => operation.actions[action],
    );
  return [];
}
export const DELIVERY_REPAIR_LABELS: Record<DeliveryRepairAction, string> = {
  retry: "Retry",
  checkIfSent: "Check if sent",
  resend: "Resend",
  dismiss: "Dismiss",
};
