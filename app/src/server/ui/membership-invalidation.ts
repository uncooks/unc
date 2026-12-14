import { BACKGROUND_SWEEP_WATCHDOG_MS, runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { uiMembershipInvalidations } from "@/server/db/schema";
import { activeUiSocketMemberships, invalidateUiSocketsForMembership } from "@/server/ui/hub";
import {
  activeUserSocketMemberships,
  invalidateUserSocketsForMembership,
} from "@/server/ui/user-hub";
import type { SocketMembershipIdentity } from "@/server/ui/membership-authority";

const POLL_INTERVAL_MS = 250;
const MEMBERSHIP_BATCH_SIZE = 100;

let beforeLocalDeliveryForTests:
  | ((identity: Readonly<SocketMembershipIdentity>) => Promise<void>)
  | undefined;

export function setBeforeLocalMembershipInvalidationForTests(
  hook: ((identity: Readonly<SocketMembershipIdentity>) => Promise<void>) | undefined,
): void {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  beforeLocalDeliveryForTests = hook;
}

export function invalidateLocalMembershipSockets(identity: SocketMembershipIdentity): void {
  invalidateUiSocketsForMembership(identity);
  invalidateUserSocketsForMembership(identity);
}

export async function deliverLocalMembershipInvalidation(
  identity: SocketMembershipIdentity,
): Promise<void> {
  await beforeLocalDeliveryForTests?.(identity);
  invalidateLocalMembershipSockets(identity);
}

function activeMemberships(): SocketMembershipIdentity[] {
  const active = new Map<string, SocketMembershipIdentity>();
  for (const identity of [...activeUiSocketMemberships(), ...activeUserSocketMemberships()]) {
    active.set(identity.membershipId, identity);
  }
  return [...active.values()];
}

/**
 * One bounded cross-instance delivery pass. Queries only membership ids held
 * by sockets in this process, in fixed-size batches. The durable row remains
 * queryable for the lifetime of any stale socket, so a missed timer or process
 * pause cannot turn into a permanent authorization gap.
 */
export async function pollUiMembershipInvalidations(
  db: AppDb,
  signal?: AbortSignal,
): Promise<void> {
  const active = activeMemberships();
  for (let offset = 0; offset < active.length; offset += MEMBERSHIP_BATCH_SIZE) {
    const batch = active.slice(offset, offset + MEMBERSHIP_BATCH_SIZE);
    const rows = await db
      .select({
        membershipId: uiMembershipInvalidations.membershipId,
        accountId: uiMembershipInvalidations.accountId,
        userId: uiMembershipInvalidations.userId,
      })
      .from(uiMembershipInvalidations)
      .where(
        inArray(
          uiMembershipInvalidations.membershipId,
          batch.map((row) => row.membershipId),
        ),
      );
    if (signal?.aborted) return;
    const activeById = new Map(batch.map((identity) => [identity.membershipId, identity]));
    for (const row of rows) {
      const identity = activeById.get(row.membershipId);
      if (identity?.accountId === row.accountId && identity.userId === row.userId) {
        invalidateLocalMembershipSockets(row);
      }
    }
  }
}

export function startUiMembershipInvalidationPoller(db: AppDb): { stop: () => void } {
  let running: object | null = null;
  const poll = () => {
    if (running) return;
    const thisRun = {};
    running = thisRun;
    void runWithTickWatchdog(
      { name: "membership invalidation", deadlineMs: BACKGROUND_SWEEP_WATCHDOG_MS },
      (signal) => pollUiMembershipInvalidations(db, signal),
    )
      .catch((error) => {
        console.error("[ws-ui] membership invalidation poll failed:", error);
      })
      .finally(() => {
        if (running === thisRun) running = null;
      });
  };
  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref();
  poll();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
