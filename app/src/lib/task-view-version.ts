import { z } from "zod";
import type { TaskCacheValue } from "@/lib/task-entity-cache";

const versionSchema = z.object({ viewVersion: z.number().int().nonnegative() });

/** The task version a slice response was read at; undefined for responses that carry none. */
export function responseViewVersion(data: TaskCacheValue | undefined): number | undefined {
  const parsed = versionSchema.safeParse(data);
  return parsed.success ? parsed.data.viewVersion : undefined;
}
