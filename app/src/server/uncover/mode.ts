import { eq } from "drizzle-orm";
import { isAutonomousTask } from "@/lib/task-policy";
import type { TaskExecutionPolicy } from "@/server/db/json-types";
import { roles } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { readUiPrefs } from "@/server/ui/ui-prefs";
import { resolveUncoverAvailability } from "./availability";

export type UncoverMode = "off" | "read" | "full";

export async function resolveUncoverMode(
  db: AppDbOrTx,
  input: { userId: string; isValidator: boolean; autonomous: boolean },
): Promise<UncoverMode> {
  const availability = await resolveUncoverAvailability(db, input.userId);
  if (availability.state !== "enabled" || !(await readUiPrefs(db, input.userId)).uncover)
    return "off";
  return input.isValidator || input.autonomous ? "read" : "full";
}

interface UncoverTask {
  createdBy: string;
  executionPolicy: TaskExecutionPolicy;
}

export function resolveTaskUncoverMode(
  db: AppDbOrTx,
  task: UncoverTask,
  isValidator: boolean,
): Promise<UncoverMode> {
  return resolveUncoverMode(db, {
    userId: task.createdBy,
    autonomous: isAutonomousTask(task),
    isValidator,
  });
}

/** A dream needs the role lookup only when it could prompt the agent to write. */
export async function resolveDreamUncoverMode(
  db: AppDbOrTx,
  task: UncoverTask,
  roleId: string,
): Promise<UncoverMode> {
  const mode = await resolveTaskUncoverMode(db, task, false);
  if (mode !== "full") return mode;
  const [role] = await db
    .select({ isValidator: roles.isValidator })
    .from(roles)
    .where(eq(roles.id, roleId))
    .limit(1);
  return role?.isValidator === false ? "full" : "read";
}
