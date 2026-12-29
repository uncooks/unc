import { sql } from "drizzle-orm";
import { artifacts, tasks } from "@/server/db/schema";

export type LockedTaskRow = Pick<typeof tasks.$inferSelect, "id" | "projectId">;

export const runningCiPredicate = sql`(
  ${artifacts.refData}->>'merge_conflict'='checking' OR
  CASE WHEN ${artifacts.refData}#>>'{repository,provider}'='gitlab'
    AND ${artifacts.refData}#>>'{gitlabCiScope,status}' IN ('success','running','failure')
    THEN ${artifacts.refData}#>>'{gitlabCiScope,status}'='running'
    ELSE jsonb_path_exists(${artifacts.refData},
      '$.keyvalue() ? (@.key like_regex "^ci_" && !(@.key like_regex "_err$") && @.value == "running")')
  END
)`;
