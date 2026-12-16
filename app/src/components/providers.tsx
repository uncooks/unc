"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCReact } from "@trpc/react-query";
import { createContext, useContext, useEffect, useState } from "react";
import type { AppRouter } from "@/server/trpc/router";
import { PERSIST_MAX_AGE } from "@/lib/client-cache/policy";
import { repositoryAccessLedger } from "@/lib/repository-access-ledger";
import { repositoryReadWitness } from "@/lib/repository-read-witness";
import { ThemeProvider } from "@/components/theme-provider";
import type { UiDarkMode } from "@/lib/ui-theme";
import { TaskEntityCacheProvider } from "@/contexts/task-entity-cache";
import { authLossLink } from "@/lib/auth-redirect";
import { createAppTrpcLinks } from "@/lib/trpc-links";
import {
  installServerReachabilityGate,
  refetchTransportFailuresOnRecovery,
} from "@/lib/server-reachability";

export const trpc = createTRPCReact<AppRouter>();

/** `trpc.useUtils()`'s return type — used by non-hook helpers (e.g. the
 *  `/ws/user` reconnect reconcile in `contexts/user-ui-events.tsx`) that take
 *  it as a plain parameter instead of calling the hook themselves. */
export type TrpcUtils = ReturnType<typeof trpc.useUtils>;

export { isNonPersistedQuery } from "@/lib/client-cache/policy";

const PublicOriginContext = createContext<string | undefined>(undefined);
export function usePublicOrigin(): string | undefined {
  return useContext(PublicOriginContext);
}

/**
 * Root providers — everything under here is loaded by the signed-out routes
 * too (`/login`, `/onboarding`, `/claim`, `/invitations`), so it is kept to
 * what those genuinely need.
 *
 * `ThemeProvider` stays because the root layout only hard-sets `.dark` for an
 * explicit preference and leaves `system` to next-themes' blocking script —
 * without it a system-dark visitor gets a light sign-in page. The tRPC and
 * react-query providers stay because all four signed-out routes call
 * `useQueryClient` (and onboarding/claim call tRPC), and because `/login` and
 * `(app)` must share ONE QueryClient for the sign-in cache purge to hold.
 *
 * Everything else — tooltips, toasts, chat verbosity, realtime, the journal
 * sweep — belongs to `AppProviders` under `(app)`.
 */
export function Providers({
  children,
  defaultDarkMode,
  publicOrigin,
}: {
  children: React.ReactNode;
  publicOrigin: string;
  /** Server-resolved dark-mode preference (DB-backed), seeds next-themes so it
   * matches the SSR-rendered `<html>` class when localStorage is empty. Client
   * toggles (which write to localStorage) still take precedence afterwards. */
  defaultDarkMode?: UiDarkMode;
}) {
  const [queryClient] = useState(() => {
    // React Query's online state also tracks whether the server answers, so
    // queries and retries pause during an outage instead of hammering it.
    installServerReachabilityGate();
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          // Freshness is pushed via the `/ws/user` signal hub
          // (`UserUiEventsProvider` invalidates precisely per change), so the
          // default focus refetch just re-pulls heavy queries (e.g. the task
          // list) redundantly on every tab switch. Disable it and treat data
          // as fresh briefly to coalesce remount refetches.
          refetchOnWindowFocus: false,
          staleTime: 10_000,
          // Coming back online continues paused fetches on its own. A blanket
          // refetch of every stale query would turn each brief outage into a
          // burst; transport-failed reads are refetched below, and the
          // socket reconnect resync catches up the rest.
          refetchOnReconnect: false,
          // Bound inactive in-memory entries to the durable cache lifetime.
          gcTime: PERSIST_MAX_AGE,
        },
      },
    });
    // Repository access and read freshness are adjudicated from every read
    // this cache runs, from the first one on. A server render keeps neither.
    if (typeof window !== "undefined") {
      repositoryAccessLedger(client);
      repositoryReadWitness(client);
    }
    return client;
  });
  useEffect(() => refetchTransportFailuresOnRecovery(queryClient), [queryClient]);
  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        // Reports `UNAUTHORIZED` to the once-only sign-in redirect. It does
        // nothing until the signed-in tree arms it. It sits in front of the
        // transport split, so search failures reach it too.
        authLossLink<AppRouter>(),
        ...createAppTrpcLinks(`${typeof window === "undefined" ? publicOrigin : ""}/api/trpc`),
      ],
    }),
  );

  return (
    <PublicOriginContext.Provider value={publicOrigin}>
      <ThemeProvider
        attribute="class"
        defaultTheme={defaultDarkMode ?? "system"}
        enableSystem
        disableTransitionOnChange
      >
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <TaskEntityCacheProvider queryClient={queryClient}>{children}</TaskEntityCacheProvider>
          </QueryClientProvider>
        </trpc.Provider>
      </ThemeProvider>
    </PublicOriginContext.Provider>
  );
}
