import { z } from "zod";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";

const id = z.string().min(1).max(255);

export const gitPatAccessSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("selected_projects"),
    projectIds: z.array(id).max(MAX_INPUT_IDS),
  }),
  z.strictObject({ mode: z.literal("all_projects") }),
]);

export type GitPatAccess = z.infer<typeof gitPatAccessSchema>;

export const gitPatRepoUrlsSchema = z.array(z.string().min(1).max(4096)).min(1).max(50);
