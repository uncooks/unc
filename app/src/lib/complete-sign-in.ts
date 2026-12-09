import type { QueryClient } from "@tanstack/react-query";
import { clearAllClientCache } from "@/lib/client-db/db";
import { authClient } from "@/lib/auth-client";
import { ensureDefaultActiveOrganization } from "@/lib/ensure-active-organization";

/** Sign-ins share the same cache purge before the signed-in app mounts. */
export async function completeSignIn(queryClient: QueryClient, userId: string): Promise<void> {
  queryClient.clear();
  await clearAllClientCache({ keepCommandsForUserId: userId });
  // A failed chunk load leaves this module-local cache uninitialized.
  await import("@/hooks/use-task-ui-events")
    .then((events) => {
      events.resetTaskEventCache();
    })
    .catch(() => {
      /* The module-local cache does not exist when its chunk fails to load. */
    });
  await ensureDefaultActiveOrganization();
  // Password sign-in runs on `passwordAuthClient`, whose store is separate:
  // without this, `authClient.useSession()` keeps the anonymous snapshot on
  // the next soft navigation (e.g. back into an unfinished onboarding).
  authClient.$store.notify("$sessionSignal");
}
