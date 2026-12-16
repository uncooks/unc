"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { disarmAuthRedirect } from "@/lib/auth-redirect";
import { shutdownRealtime } from "@/contexts/realtime-shutdown";
import { resetTaskEventCache } from "@/hooks/use-task-ui-events";
import { clearAllClientCache } from "@/lib/client-db/db";
import { closeHistoricalBranchOpens } from "@/lib/historical-branch-open";

/** Sign the viewer out and tear down every client cache before leaving for `/login`. */
export function useSignOut(): { signOut: () => Promise<void>; signingOut: boolean } {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [signingOut, setSigningOut] = useState(false);

  async function signOut(): Promise<void> {
    // First and synchronous: a branch open pending now, or clicked while the
    // sign-out request is in flight, must never navigate for this session.
    closeHistoricalBranchOpens();
    setSigningOut(true);
    disarmAuthRedirect();
    await authClient.signOut();
    // Before any cache teardown: `/ws/user` re-seeds the query cache and
    // `/ws/ui` re-seeds the Dexie journal, so a frame landing mid-purge leaves
    // the outgoing user's data behind.
    shutdownRealtime();
    // Drop the in-memory + IndexedDB-persisted react-query cache (and the
    // in-memory per-task event cache) so the next user on this machine never
    // paints the previous user's data. Must be awaited BEFORE navigating —
    // the per-query persister lazily restores from the same IndexedDB store
    // on mount, so a race here could paint the outgoing user's cards for the
    // next session.
    queryClient.clear();
    resetTaskEventCache();
    await clearAllClientCache();
    router.push("/login");
    router.refresh();
    setSigningOut(false);
  }

  return { signOut, signingOut };
}
