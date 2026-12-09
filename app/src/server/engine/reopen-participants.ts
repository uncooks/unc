import type { Tx } from "@/server/task-state/tx";

/** Transaction-local participants share one canonical reopen registration seam. */
export interface ReopenParticipant {
  /** Stable resource namespace; participants acquire their own resources in sorted order. */
  key: string;
  prelock: (tx: Tx) => Promise<void>;
  applyPinned: (tx: Tx) => Promise<void>;
}
interface ReopenParticipants {
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  reviewPrelock?: (tx: Tx) => Promise<void>;
  reopenParticipants?: readonly ReopenParticipant[];
}
const ordered = (input: ReopenParticipants) => {
  const participants = [...(input.reopenParticipants ?? [])].sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  if (new Set(participants.map((participant) => participant.key)).size !== participants.length)
    throw new Error("duplicate reopen participant resource namespace");
  return participants;
};

/**
 * Integration authority/principal precede runtime authority/capacity where applicable,
 * then one parent-first document/owner task NKU batch, live delivery, routing keys
 * and subject, sorted document UPDATE/grants, and pending input. Grant-only readers do
 * not lock foreign creator agents: they never write document rows or those FK values.
 * applyPinned precedes pending reservations; settlement only consumes pinned work.
 */
export async function prelockReopenParticipants(tx: Tx, input: ReopenParticipants): Promise<void> {
  await input.beforeTaskLock?.(tx);
  await input.reviewPrelock?.(tx);
  for (const participant of ordered(input)) await participant.prelock(tx);
}
export async function applyPinnedReopenParticipants(
  tx: Tx,
  input: ReopenParticipants,
): Promise<void> {
  for (const participant of ordered(input)) await participant.applyPinned(tx);
}
