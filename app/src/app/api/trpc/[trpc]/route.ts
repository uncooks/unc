import { repositoryCutoverFixture } from "@/lib/e2e-mode";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createProjectAccessBatch } from "@/server/trpc/access";

async function handler(req: Request) {
  let router = appRouter;
  if (repositoryCutoverFixture()) {
    await ensureE2ePgliteBeforeDb();
    const { repositoryFixtureRoot } = await import("@/server/trpc/repository-root");
    router = repositoryFixtureRoot(getDb()).router;
  }
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router,
    createContext: async ({ info }) => {
      const ctx = await createTRPCContext(req.headers);
      ctx.requestCallCount = info.calls.length;
      if (info.isBatchCall && info.type === "query")
        ctx.projectAccessBatch = createProjectAccessBatch(ctx.db);
      return ctx;
    },
  });
}

export function GET(req: Request) {
  return handler(req);
}

export function POST(req: Request) {
  return handler(req);
}
