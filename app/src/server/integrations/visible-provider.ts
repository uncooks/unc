import { ne } from "drizzle-orm";
import { accountIntegrations } from "@/server/db/schema";

/** Account PAT storage has no public inventory, binding or management surface. */
export function visibleIntegrationProvider() {
  return ne(accountIntegrations.provider, "git_pat");
}
