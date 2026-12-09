import { createTRPCClient } from "@trpc/client";
import { createAppTrpcLinks } from "@/lib/trpc-links";
import type { AppRouter } from "@/server/trpc/router";

export const trpcVanillaClient = createTRPCClient<AppRouter>({
  links: createAppTrpcLinks("/api/trpc"),
});
