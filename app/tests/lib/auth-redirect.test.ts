import {
  readTaskEventCache,
  rememberTaskEvents,
  type TaskEventCacheEntry,
} from "@/lib/task-event-cache";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  armAuthRedirect,
  authLossLink,
  disarmAuthRedirect,
  handlePolicyClose,
  isUnauthorizedError,
  loginHref,
  onLivePolicyClose,
  probeSessionLoss,
  reportAuthLoss,
  resetAuthRedirectForTests,
} from "@/lib/auth-redirect";
import { commandFailure } from "@/lib/command-outbox";
import {
  cancelAllHistoricalBranchOpens,
  reopenHistoricalBranchOpens,
  startHistoricalBranchOpen,
  type ReservedTab,
} from "@/lib/historical-branch-open";
import { completeSignIn } from "@/lib/complete-sign-in";
import { loginPath, safeNextPath } from "@/lib/safe-next-path";
import { QueryClient } from "@tanstack/react-query";
import { protectedProcedure, router, type TRPCContext } from "@/server/trpc/init";

interface SessionProbe {
  data: { user: { id: string } } | null;
  error: { status: number } | null;
}
const getSession = vi.fn<() => Promise<SessionProbe>>();
const notifySession = vi.hoisted(() => vi.fn<(signal: string) => void>());
vi.mock("@/lib/auth-client", () => ({
  authClient: { getSession: () => getSession(), $store: { notify: notifySession } },
}));
const clearAllClientCache = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/lib/client-db/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-db/db")>()),
  clearAllClientCache,
}));
const ensureDefaultActiveOrganization = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/lib/ensure-active-organization", () => ({ ensureDefaultActiveOrganization }));

function stubLocation(pathname: string, search = "", hash = "") {
  vi.stubGlobal("window", { location: { pathname, search, hash } });
}

beforeEach(() => {
  resetAuthRedirectForTests();
  stubLocation("/acme/web/12", "?planId=p1", "#finding");
});
afterEach(() => {
  cancelAllHistoricalBranchOpens();
  reopenHistoricalBranchOpens();
  vi.unstubAllGlobals();
  getSession.mockReset();
});

/** A branch open whose reply never arrives, so only an invalidation settles it. */
function pendingBranchOpen() {
  const tab: ReservedTab & { closed: boolean } = {
    opener: null,
    closed: false,
    close: () => {
      tab.closed = true;
    },
    document: { URL: "about:blank" } as Document,
  };
  vi.stubGlobal("window", { location: window.location, addEventListener: () => undefined });
  const handle = startHistoricalBranchOpen({ taskId: "t", artifactId: "a" }, "p", {
    reserve: () => tab,
    resolve: () => new Promise<string | null>(() => undefined),
    isCurrent: () => true,
  });
  return { tab, handle };
}

describe("sign-in redirect", () => {
  it("keeps password callback redirects under form control until cache cleanup completes", async () => {
    const location = { origin: "http://localhost:3000", href: "/login?next=%2Facme%2Fweb%2F12" };
    vi.stubGlobal("window", { location });
    const { passwordAuthClient } =
      await vi.importActual<typeof import("@/lib/auth-client")>("@/lib/auth-client");
    const result = await passwordAuthClient.signIn.email(
      { email: "member@example.com", password: "password12345", callbackURL: "/login" },
      {
        customFetchImpl: () =>
          Promise.resolve(
            Response.json({
              redirect: true,
              url: "/login",
              token: "session",
              user: { id: "member" },
            }),
          ),
      },
    );
    expect(result.error).toBeNull();
    expect(result.data?.redirect).toBe(true);
    expect(location.href).toBe("/login?next=%2Facme%2Fweb%2F12");
  });

  it("builds the return path from path, search and hash", () => {
    expect(loginHref({ pathname: "/acme/web/12", search: "?planId=p1", hash: "#f" })).toBe(
      `/login?next=${encodeURIComponent("/acme/web/12?planId=p1#f")}`,
    );
    expect(loginHref({ pathname: "/", search: "", hash: "" })).toBe("/login");
  });

  it("does nothing before the signed-in tree arms it", () => {
    const navigate = vi.fn();
    reportAuthLoss();
    armAuthRedirect(navigate);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("navigates once however many failures report", () => {
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    reportAuthLoss();
    reportAuthLoss();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      `/login?next=${encodeURIComponent("/acme/web/12?planId=p1#finding")}`,
    );
  });

  it("closes branch opens before navigating, and refuses new ones until reopened", async () => {
    const { tab, handle } = pendingBranchOpen();
    const navigate = vi.fn(() => {
      expect(tab.closed).toBe(true);
    });
    armAuthRedirect(navigate);
    reportAuthLoss();
    expect(navigate).toHaveBeenCalledOnce();
    await expect(handle.outcome).resolves.toBe("stale");
    const refused = pendingBranchOpen();
    await expect(refused.handle.outcome).resolves.toBe("ignored");
  });

  it("stays put on /login", () => {
    stubLocation("/login");
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    reportAuthLoss();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("stays put after sign-out disarms it", () => {
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    disarmAuthRedirect();
    reportAuthLoss();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("disarms on cleanup", () => {
    const navigate = vi.fn();
    armAuthRedirect(navigate)();
    reportAuthLoss();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("websocket policy close", () => {
  it("redirects when the session is gone and skips revalidation", async () => {
    const navigate = vi.fn();
    const revalidate = vi.fn();
    armAuthRedirect(navigate);
    onLivePolicyClose(revalidate);
    getSession.mockResolvedValue({ data: null, error: null });
    handlePolicyClose();
    await vi.waitFor(() => {
      expect(navigate).toHaveBeenCalledOnce();
    });
    expect(revalidate).not.toHaveBeenCalled();
  });

  it("revalidates route access when the session is alive", async () => {
    const navigate = vi.fn();
    const revalidate = vi.fn();
    armAuthRedirect(navigate);
    onLivePolicyClose(revalidate);
    getSession.mockResolvedValue({ data: { user: { id: "u" } }, error: null });
    handlePolicyClose();
    await vi.waitFor(() => {
      expect(revalidate).toHaveBeenCalledOnce();
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("cancels branch opens synchronously, before the session probe answers", async () => {
    const { tab, handle } = pendingBranchOpen();
    getSession.mockReturnValue(new Promise<SessionProbe>(() => undefined));
    handlePolicyClose();
    expect(tab.closed).toBe(true);
    await expect(handle.outcome).resolves.toBe("stale");
    const next = pendingBranchOpen();
    expect(next.tab.closed).toBe(false);
  });

  it("treats a failed probe as proving nothing", async () => {
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    getSession.mockResolvedValue({ data: null, error: { status: 503 } });
    const revalidate = vi.fn();
    onLivePolicyClose(revalidate);
    handlePolicyClose();
    await vi.waitFor(() => {
      expect(revalidate).toHaveBeenCalledOnce();
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("can retry after a session probe throws before returning a promise", async () => {
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    getSession.mockImplementationOnce(() => {
      throw new Error("session probe failed");
    });
    await expect(probeSessionLoss()).resolves.toBe(true);

    getSession.mockResolvedValueOnce({ data: null, error: null });
    await expect(probeSessionLoss()).resolves.toBe(false);
    expect(navigate).toHaveBeenCalledOnce();
  });
});

describe("tRPC auth loss through the real server formatter", () => {
  const appRouter = router({
    read: protectedProcedure.input(z.object({ n: z.number() })).query(({ input }) => input.n),
    send: protectedProcedure.input(z.object({ text: z.string() })).mutation(() => true),
  });
  type TestRouter = typeof appRouter;
  const fetchViaHandler = (url: URL | RequestInfo, init?: RequestInit) =>
    fetchRequestHandler({
      endpoint: "/api/trpc",
      req: new Request(url, init),
      router: appRouter,
      createContext: (): TRPCContext => ({ db: null as never, session: null }),
      onError: () => undefined,
    });
  const client = () =>
    createTRPCClient<TestRouter>({
      links: [
        authLossLink<TestRouter>(),
        httpBatchLink({
          url: "http://test.local/api/trpc",
          transformer: superjson,
          fetch: fetchViaHandler,
        }),
      ],
    });

  it("reports UNAUTHORIZED as an unknown outcome, never a refusal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = await client()
      .send.mutate({ text: "hi" })
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(error).toBeInstanceOf(TRPCClientError);
    if (!error) throw new Error("expected an UNAUTHORIZED failure");
    expect(isUnauthorizedError(error)).toBe(true);
    expect(commandFailure(error)).toEqual({
      message: "Authentication required",
      refused: false,
    });
  });

  it("navigates once for a batch whose members all fail UNAUTHORIZED", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const navigate = vi.fn();
    armAuthRedirect(navigate);
    const trpc = client();
    const results = await Promise.allSettled([
      trpc.read.query({ n: 1 }),
      trpc.read.query({ n: 2 }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(navigate).toHaveBeenCalledOnce();
  });
});

describe("sign-in completion", () => {
  it("clears the task event cache before activating the organization and refreshing the session", async () => {
    const order: string[] = [];
    const taskId = "task-1";
    const entry = {
      events: [],
      resumeAfter: null,
      verbosity: "concise",
    } satisfies TaskEventCacheEntry;
    rememberTaskEvents(taskId, entry);
    clearAllClientCache.mockImplementation(async () => {
      await Promise.resolve();
      expect(readTaskEventCache(taskId)).toBe(entry);
      order.push("cache");
    });
    ensureDefaultActiveOrganization.mockImplementation(() => {
      expect(readTaskEventCache(taskId)).toBeUndefined();
      order.push("activate");
      return Promise.resolve();
    });
    notifySession.mockImplementation((signal) => {
      order.push(signal);
    });

    await completeSignIn(new QueryClient(), "user-1");

    expect(readTaskEventCache(taskId)).toBeUndefined();
    expect(order).toEqual(["cache", "activate", "$sessionSignal"]);
  });
});

describe("login return path", () => {
  const rejected = [
    null,
    "",
    "home",
    "https://evil.example/x",
    "//evil.example/x",
    "/.//evil.example/x",
    "/a/..//evil.example/x",
    "/%2e//evil.example/x",
    "/\\evil.example",
    "/%5Cevil.example",
  ];

  it("accepts same-origin paths and rejects ones that leave the origin", () => {
    expect(safeNextPath("/oauth/consent?request=abc")).toBe("/oauth/consent?request=abc");
    expect(safeNextPath("/acme/web/12?planId=p1#f")).toBe("/acme/web/12?planId=p1#f");
    for (const raw of rejected) expect(safeNextPath(raw), String(raw)).toBeNull();
  });

  it("carries only a safe next into the provider retry and sign-in-again URLs", () => {
    expect(loginPath("/oauth/consent?request=abc", { provider: "github" })).toBe(
      "/login?provider=github&next=%2Foauth%2Fconsent%3Frequest%3Dabc",
    );
    expect(loginPath("/oauth/consent?request=abc")).toBe(
      "/login?next=%2Foauth%2Fconsent%3Frequest%3Dabc",
    );
    for (const raw of rejected) {
      expect(loginPath(raw, { provider: "github" }), String(raw)).toBe("/login?provider=github");
      expect(loginPath(raw), String(raw)).toBe("/login");
    }
  });
});
