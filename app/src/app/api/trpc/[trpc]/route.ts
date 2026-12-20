import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createProjectAccessBatch } from "@/server/trpc/access";

async function handler(req: Request) {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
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
