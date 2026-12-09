import { z } from "zod";
import { taskEntitySchema } from "@/lib/task-state/entity";
import type { TaskCacheValue, TaskCacheRecord } from "@/lib/task-entity-cache";

/** Query payloads retain Dates through superjson. */
export const taskCacheValueSchema: z.ZodType<TaskCacheValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.date(),
    z.null(),
    z.undefined(),
    z.array(taskCacheValueSchema),
    z.record(z.string(), taskCacheValueSchema),
  ]),
);

export const taskCacheRecordSchema = z.record(z.string(), taskCacheValueSchema);
const versionEntriesSchema = z.array(z.tuple([z.string(), z.number().int().nonnegative()]));

export const taskEntityCacheCheckpointSchema = z.object({
  entities: z.array(taskEntitySchema),
  envelopes: z.array(
    z.object({
      key: z.string(),
      kind: z.enum(["list", "done", "search", "snapshot"]),
      input: taskCacheRecordSchema,
      queryKey: z.array(taskCacheValueSchema),
      slots: z.record(z.string(), z.array(z.string())),
      meta: z.array(z.tuple([z.string(), taskCacheRecordSchema])),
      base: taskCacheValueSchema,
      coveredCursor: z.number().int().nonnegative().optional(),
    }),
  ),
  tombstoneVersions: versionEntriesSchema,
  releasedVersions: versionEntriesSchema,
});

export type TaskEntityCacheCheckpoint = z.infer<typeof taskEntityCacheCheckpointSchema>;
export type TaskEntityCheckpointEnvelope = TaskEntityCacheCheckpoint["envelopes"][number];

export function isTaskCacheRecord(value: TaskCacheValue): value is TaskCacheRecord {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}
