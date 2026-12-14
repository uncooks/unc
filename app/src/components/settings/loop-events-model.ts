import type { JsonObject, JsonValue } from "@/lib/json-value";
import { forgeConversationLabel } from "@/lib/forge-labels";
/** Operations are already scoped to this loop's created tasks / attached channels by the RPC. */
export interface LoopDeliveryEvent {
  id: string;
  taskId: string | null;
  admittedAt: Date;
}
export interface LoopDeliveryOperation {
  id: string;
  taskId: string | null;
  deliveryId: string | null;
  createdAt: Date;
  status: "pending" | "sending" | "sent" | "failed" | "unconfirmed" | "superseded";
  resolution: "dismissed" | "resent" | null;
  actions: { retry: boolean; checkIfSent: boolean; resend: boolean; dismiss: boolean };
}
export type LoopRepairAction = keyof LoopDeliveryOperation["actions"];
export type LoopDeliveryState = LoopDeliveryOperation["status"] | "dismissed" | null;

/** A task operation belongs to exactly one delivery: its latest preceding event, including hidden decisions. */
export function attributeLoopOperations<T extends LoopDeliveryOperation>(
  events: readonly LoopDeliveryEvent[],
  operations: readonly T[],
): Map<string, T[]> {
  const result = new Map(events.map((event) => [event.id, [] as T[]]));
  const latestFirst = [...events].sort(
    (left, right) =>
      right.admittedAt.getTime() - left.admittedAt.getTime() || right.id.localeCompare(left.id),
  );
  for (const operation of operations) {
    const deliveryId =
      operation.deliveryId ??
      latestFirst.find(
        (event) =>
          operation.taskId !== null &&
          event.taskId === operation.taskId &&
          event.admittedAt <= operation.createdAt,
      )?.id;
    if (deliveryId) result.get(deliveryId)?.push(operation);
  }
  return result;
}
const severity = { failed: 5, unconfirmed: 4, sending: 3, pending: 2, sent: 1, superseded: 0 };
export function loopDeliveryState(operations: readonly LoopDeliveryOperation[]): LoopDeliveryState {
  if (!operations.length) return null;
  const live = operations.filter(
    (operation) => operation.resolution !== "dismissed" && operation.status !== "superseded",
  );
  if (!live.length)
    return operations.some((operation) => operation.resolution === "dismissed")
      ? "dismissed"
      : "superseded";
  return live.reduce((worst, operation) =>
    severity[operation.status] > severity[worst.status] ? operation : worst,
  ).status;
}
export { deliveryRepairActions as loopRepairActions } from "@/lib/delivery-repair";

/** Structural JSON comparison for destination labels; no server routing code in the client bundle. */
export function sameLoopDestination(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameLoopDestination(value, right[index] ?? null))
    );
  if (Array.isArray(right)) return false;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([key, value]) => Object.hasOwn(right, key) && sameLoopDestination(value, right[key] ?? null),
    )
  );
}

interface LoopChannelDestination {
  provider: string;
  kind: string;
  destination: JsonObject;
}

/** Listed option label, else a coordinate label for forge conversations, which are never listed. */
export function loopChannelLabel(
  channel: LoopChannelDestination,
  options: readonly (LoopChannelDestination & { label: string })[],
): string {
  const option = options.find(
    (item) =>
      item.provider === channel.provider &&
      item.kind === channel.kind &&
      sameLoopDestination(item.destination, channel.destination),
  );
  if (option) return option.label;
  const { repoPath, targetKind, number } = channel.destination;
  if (
    (channel.provider === "github" || channel.provider === "gitlab") &&
    typeof repoPath === "string" &&
    (targetKind === "issue") === (channel.kind === "issue_comment") &&
    ["issue_comment", "pr_comment"].includes(channel.kind) &&
    typeof targetKind === "string" &&
    typeof number === "number"
  )
    return forgeConversationLabel(channel.provider, { repoPath, targetKind, number });
  return "Unavailable destination";
}

/** The named settings pane includes 3rem of desktop body padding. At 51rem it
 * leaves 48rem for readable table columns; narrower panes use labeled cards. */
export const LOOP_CARD_TABLE =
  "table-fixed @max-[51rem]/settings:block @max-[51rem]/settings:[&_thead]:hidden @max-[51rem]/settings:[&_tbody]:block @max-[51rem]/settings:[&_tr]:mb-3 @max-[51rem]/settings:[&_tr]:grid @max-[51rem]/settings:[&_tr]:grid-cols-2 @max-[51rem]/settings:[&_tr]:rounded-md @max-[51rem]/settings:[&_tbody_tr]:border @max-[51rem]/settings:[&_tbody_tr:last-child]:border @max-[51rem]/settings:[&_td]:min-w-0 @max-[51rem]/settings:[&_td]:max-w-none @max-[51rem]/settings:[&_td]:whitespace-normal";
