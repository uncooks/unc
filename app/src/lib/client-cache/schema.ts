import { z } from "zod";
import {
  taskCacheValueSchema,
  taskEntityCacheCheckpointSchema,
} from "@/lib/task-entity-cache-checkpoint";

const cacheScope = { buster: z.string(), userId: z.string(), savedAt: z.number().nonnegative() };

export const clientCheckpointSchema = taskEntityCacheCheckpointSchema.extend(cacheScope);
export type ClientCheckpoint = z.infer<typeof clientCheckpointSchema>;

export const clientShellQuerySchema = z.object({
  ...cacheScope,
  queryKey: z.array(taskCacheValueSchema),
  data: taskCacheValueSchema,
  dataUpdatedAt: z.number().nonnegative(),
});
export type ClientShellQuery = z.infer<typeof clientShellQuerySchema>;

export const detailKeySchema = z.tuple([
  z.tuple([z.literal("task"), z.string()]),
  z.object({
    input: z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }),
    type: z.literal("query"),
  }),
]);
