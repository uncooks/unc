"use client";

import {
  deliveryRepairActions,
  DELIVERY_REPAIR_LABELS,
  type DeliveryRepairAction,
  type DeliveryRepairOperation,
} from "@/lib/delivery-repair";

export function DeliveryRepairActions<T extends DeliveryRepairOperation>({
  operation,
  canManage,
  pending,
  onAction,
  testIdPrefix = "delivery-repair",
}: {
  operation: T;
  canManage: boolean;
  pending: boolean;
  onAction: (operation: T, action: DeliveryRepairAction) => void;
  testIdPrefix?: string;
}) {
  const actions = deliveryRepairActions(operation, canManage);
  if (!actions.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {actions.map((action) => (
        <button
          type="button"
          key={action}
          className="btn btn-ghost text-11"
          data-testid={`${testIdPrefix}-${action}`}
          disabled={pending}
          onClick={(event) => {
            event.stopPropagation();
            onAction(operation, action);
          }}
        >
          {DELIVERY_REPAIR_LABELS[action]}
        </button>
      ))}
    </div>
  );
}
