import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "@/server/trpc/router";

export function createTrpcClient(baseURL: string, cookieHeader?: string) {
  const root = baseURL.replace(/\/$/, "");
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${root}/api/trpc`,
        transformer: superjson,
        headers: () => ({
          Connection: "close",
          ...(cookieHeader !== undefined && cookieHeader !== "" ? { cookie: cookieHeader } : {}),
        }),
      }),
    ],
  });
}
