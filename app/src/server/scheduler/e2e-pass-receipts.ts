import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { randomUUID } from "node:crypto";
import type { ClaimedWakeup } from "./wakeups";

export interface RuntimePassReceipt {
  runtimeId: string;
  requestIds: readonly string[];
  connectionId: string;
  connectionSeq: number;
  claimedSeq: number;
  claimedAt: Date;
  completedAt: Date;
  leaseToken: string;
}

const registry = globalThis as typeof globalThis & {
  __unc_e2e_runtimePassReceipts?: Map<string, RuntimePassReceipt[]>;
  __unc_e2e_runtimePassFences?: Map<string, RuntimePassFence[]>;
};
const receipts = (registry.__unc_e2e_runtimePassReceipts ??= new Map<
  string,
  RuntimePassReceipt[]
>());

interface RuntimePassFence {
  requestId: string;
  runtimeId: string;
  connectionId: string;
  connectionSeq: number;
  requestedSeq: number;
  requestedAt: Date;
  excludedLeaseToken: string | null;
}
const fences = (registry.__unc_e2e_runtimePassFences ??= new Map<string, RuntimePassFence[]>());

/** Register while the aging transaction still holds the requested wakeup row. */
export function registerRuntimePassFence(
  fence: Omit<RuntimePassFence, "requestId">,
): RuntimePassFence {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only runtime pass fence");
  const registered = { ...fence, requestId: randomUUID() };
  fences.set(fence.runtimeId, [...(fences.get(fence.runtimeId) ?? []), registered].slice(-100));
  return registered;
}

/** Snapshot before running a pass. An already running pass cannot satisfy a new fence. */
export function runtimePassFenceIds(wakeup: ClaimedWakeup): string[] {
  if (!e2eFixturesEnabled() || wakeup.lane !== "normal") return [];
  return (fences.get(wakeup.runtimeId) ?? [])
    .filter(
      (fence) =>
        wakeup.claimedConnectionId === fence.connectionId &&
        wakeup.claimedConnectionSeq === fence.connectionSeq &&
        wakeup.claimedSeq >= fence.requestedSeq &&
        wakeup.leaseToken !== fence.excludedLeaseToken,
    )
    .map((fence) => fence.requestId);
}

/** Called only after a successful worker pass and its session-fenced completion. */
export function recordRuntimePassReceipt(
  wakeup: ClaimedWakeup,
  completedAt: Date,
  requestIds: readonly string[],
): void {
  if (!e2eFixturesEnabled() || wakeup.lane !== "normal") return;
  const rows = receipts.get(wakeup.runtimeId) ?? [];
  rows.push({
    runtimeId: wakeup.runtimeId,
    requestIds,
    connectionId: wakeup.claimedConnectionId,
    connectionSeq: wakeup.claimedConnectionSeq,
    claimedSeq: wakeup.claimedSeq,
    claimedAt: wakeup.claimedAt,
    completedAt,
    leaseToken: wakeup.leaseToken,
  });
  receipts.set(wakeup.runtimeId, rows.slice(-100));
}

export function runtimePassReceipts(runtimeId: string): readonly RuntimePassReceipt[] {
  return e2eFixturesEnabled() ? (receipts.get(runtimeId) ?? []) : [];
}
