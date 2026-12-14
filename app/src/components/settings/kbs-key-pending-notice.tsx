"use client";

import { trpc } from "@/components/providers";

export function useKbsKeyPending(accountId: string | undefined): boolean {
  const status = trpc.account.kbsStatus.useQuery(
    { accountId: accountId ?? "" },
    { enabled: !!accountId },
  );
  return status.data?.pending === true;
}

export function KbsKeyPendingNotice() {
  return (
    <p role="status" className="rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-t1">
      KBS key not registered. Open organization settings to register the account key before sealing
      secrets or creating runtimes.
    </p>
  );
}
