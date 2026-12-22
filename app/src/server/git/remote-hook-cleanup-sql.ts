import { sql } from "drizzle-orm";
import { projectHookCleanups as cleanups } from "@/server/db/schema";

// A positive receipt may precede adoption. Retain it until teardown consumes
// that exact installed generation.
export const freeOfInstalledPointer = sql`not exists (select from project_git_remotes r
  where r.id=${cleanups.remoteId} and r.project_id=${cleanups.remoteProjectId}
    and r.account_id=${cleanups.accountId} and r.webhook_id=${cleanups.hookId}
    and r.webhook_installed_generation=${cleanups.installedGeneration}
    and ${cleanups.outcome}='deleted')`;
