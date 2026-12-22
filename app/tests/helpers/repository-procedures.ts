import type { AppDb } from "@/server/db/client";
import type { HardDeletionInput } from "@/server/engine/hard-deletion";
import { createRemoteAutomation } from "@/server/git/remote-automation";
import { router } from "@/server/trpc/init";
import { accountDeletionProcedure } from "@/server/trpc/routers/account";
import { projectDeletionProcedure } from "@/server/trpc/routers/project";

export function repositoryDeletionProcedures(db: AppDb) {
  const { deletion } = createRemoteAutomation(db);
  const removeTenant = (connection: AppDb, input: HardDeletionInput) => {
    if (connection !== db) throw new Error("Deletion database mismatch");
    return deletion.remove(input);
  };
  return {
    project: router({ deleteForAccount: projectDeletionProcedure(removeTenant) }),
    account: router({ delete: accountDeletionProcedure(removeTenant) }),
  };
}
