import type { TRPCLink } from "@trpc/client";
import type { AnyRouter } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import {
  cancelAllHistoricalBranchOpens,
  closeHistoricalBranchOpens,
} from "@/lib/historical-branch-open";

/**
 * One sign-in redirect per page load for a session that is gone.
 *
 * The signed-in tree arms it (`AppProviders`). The signed-out routes (`/login`,
 * `/onboarding`, `/claim`, `/invitations`) share the same tRPC client but never
 * arm it, so an `UNAUTHORIZED` there stays a local error.
 *
 * The redirect is a full navigation: it drops sockets, outbox timers and every
 * in-memory cache in one step. Durable command rows stay in IndexedDB, and the
 * login form keeps them for the same user (`clearAllClientCache`), so the
 * outbox resends them under the same command id after sign-in.
 */

type Navigate = (url: string) => void;

let navigate: Navigate | null = null;
let fired = false;
let probe: Promise<void> | null = null;

function assignLocation(url: string): void {
  window.location.assign(url);
}

export function armAuthRedirect(target: Navigate = assignLocation): () => void {
  navigate = target;
  return () => {
    if (navigate === target) navigate = null;
  };
}

/**
 * Stop redirecting until the next `armAuthRedirect`. Sign-out calls it before
 * ending the session: queries racing the sign-out then fail UNAUTHORIZED, and
 * the user goes to plain `/login` with no return path.
 */
export function disarmAuthRedirect(): void {
  navigate = null;
}

/** `/login?next=<path+search+hash>` for the page the user is on. */
export function loginHref(location: { pathname: string; search: string; hash: string }): string {
  const next = `${location.pathname}${location.search}${location.hash}`;
  return next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
}

/** Send the user to `/login` once. A no-op before arming and on `/login` itself. */
export function reportAuthLoss(): void {
  if (fired || !navigate || typeof window === "undefined") return;
  if (window.location.pathname === "/login") return;
  fired = true;
  // The old page stays live until the login document commits; a branch reply
  // arriving in that window must not navigate.
  closeHistoricalBranchOpens();
  navigate(loginHref(window.location));
}

export function isUnauthorizedError(error: Error): boolean {
  const data = "data" in error ? error.data : undefined;
  return (
    data !== null && typeof data === "object" && "code" in data && data.code === "UNAUTHORIZED"
  );
}

/**
 * Passes every operation through and reports `UNAUTHORIZED` failures. Sits in
 * front of the terminating link, so queries, mutations, each member of a batch
 * and vanilla `utils.client` calls (the command outbox) all reach it.
 */
export function authLossLink<TRouter extends AnyRouter>(): TRPCLink<TRouter> {
  return () =>
    ({ next, op }) =>
      observable((observer) =>
        next(op).subscribe({
          next: (value) => {
            observer.next(value);
          },
          error: (error) => {
            if (isUnauthorizedError(error)) reportAuthLoss();
            observer.error(error);
          },
          complete: () => {
            observer.complete();
          },
        }),
      );
}

/**
 * A websocket policy close (1008) does not say why. Ask Better Auth whether the
 * session still exists. Resolves `true` when it does, `false` after reporting
 * the loss. A failed probe (network, server down) resolves `true`: it proves
 * nothing about the session, and the caller's normal retry policy applies.
 */
export function probeSessionLoss(): Promise<boolean> {
  probe ??= (async () => {
    try {
      const { authClient } = await import("@/lib/auth-client");
      const { data, error } = await authClient.getSession();
      if (!error && !data) reportAuthLoss();
    } catch {
      /* see above */
    } finally {
      probe = null;
    }
  })();
  return probe.then(() => !fired);
}

const policyCloseListeners = new Set<() => void>();

/**
 * Subscribe to websocket policy closes that happened with the session still
 * alive. That is the membership-removal path (`member.remove` closes both hubs
 * with 1008 "Authorization revoked"), and warm caches never ask the server
 * again on their own, so the subscriber revalidates what the route shows.
 */
export function onLivePolicyClose(listener: () => void): () => void {
  policyCloseListeners.add(listener);
  return () => {
    policyCloseListeners.delete(listener);
  };
}

/** A hub closed with 1008: redirect when the session is gone, else revalidate access. */
export function handlePolicyClose(): void {
  // Before the probe: the close may be a membership removal, and a branch reply
  // must not navigate while the session and the route are being rechecked.
  cancelAllHistoricalBranchOpens();
  void probeSessionLoss().then((alive) => {
    if (!alive) return;
    for (const listener of policyCloseListeners) listener();
  });
}

export function resetAuthRedirectForTests(): void {
  policyCloseListeners.clear();
  navigate = null;
  fired = false;
  probe = null;
}
