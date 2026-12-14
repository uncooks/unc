import { refreshChannelStatusSnapshots } from "@/server/integrations/outbound/status-snapshot";

/**
 * Per-task owner settlement: card demand is registered at logical mutation time,
 * with options merged across writers. One keyed preparation refreshes channel
 * snapshots after the root body; the root final statement assigns card numbers.
 */
import {
  collectPrecommitPreparation,
  hasDispatchCollection,
  hasPrecommitPreparation,
} from "@/server/scheduler/dispatch-collection";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  registerTaskCardUpsert,
  recordPendingCardCursor,
  type CardCursorTarget,
  type CardCursorRecordOptions,
} from "./card-cursor";
import { taskCardTransactionState } from "./card-cursor-intents";
import type { Tx } from "./tx";

const settleKey = (taskId: string) => `owner-settle:${taskId}`;
const settledKey = (taskId: string) => `owner-settle:${taskId}:done`;
const channelKey = (taskId: string) => `channel-status:${taskId}`;
const noop = () => Promise.resolve();

function mark(tx: AppDbOrTx, key: string): void {
  collectPrecommitPreparation(tx, key, noop);
}

function assertNotSettled(tx: AppDbOrTx, taskId: string): void {
  if (hasPrecommitPreparation(tx, settledKey(taskId)))
    throw new Error(`task ${taskId} owner settlement already ran in this commit`);
}

function registerSettlement(tx: AppDbOrTx, taskId: string): void {
  collectPrecommitPreparation(tx, settleKey(taskId), async (ownerTx) => {
    const root = ownerTx as Tx;
    mark(root, settledKey(taskId));
    if (hasPrecommitPreparation(root, channelKey(taskId))) {
      await refreshChannelStatusSnapshots(root, taskId, {
        refreshReceipts: hasPrecommitPreparation(root, `${channelKey(taskId)}:receipts`),
      });
    }
  });
}

/**
 * Mark the task's channel status dirty. Returns false when the handle has no
 * collection; the caller then refreshes inline.
 */
export function demandChannelStatusSettlement(
  tx: AppDbOrTx,
  taskId: string,
  options: { refreshReceipts?: boolean } = {},
): boolean {
  if (!hasDispatchCollection(tx)) return false;
  assertNotSettled(tx, taskId);
  mark(tx, channelKey(taskId));
  if (options.refreshReceipts) mark(tx, `${channelKey(taskId)}:receipts`);
  registerSettlement(tx, taskId);
  return true;
}

/**
 * Register one pending owner cursor and merge subsequent demand options.
 * Returns false when the handle has no collection.
 */
export function demandCardSettlement(
  tx: AppDbOrTx,
  target: CardCursorTarget,
  options: CardCursorRecordOptions = {},
): boolean {
  if (!hasDispatchCollection(tx)) return false;
  const taskId = target.taskId;
  assertNotSettled(tx, taskId);
  const state = taskCardTransactionState(tx);
  if (!state) throw new Error("Owner settlement requires a collecting transaction");
  const previous = state.ownerCards.get(taskId);
  if (previous) recordPendingCardCursor(tx as Tx, { ...target, cursorRef: previous }, options);
  else state.ownerCards.set(taskId, registerTaskCardUpsert(tx, target, options));
  registerSettlement(tx, taskId);
  return true;
}
