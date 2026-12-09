import { z } from "zod";

export const forgeSourceSchema = z.strictObject({
  provider: z.enum(["github", "gitlab"]),
  host: z.string().min(1),
  forgeRepoId: z.string().min(1),
});
export type ForgeSource = z.infer<typeof forgeSourceSchema>;
export type ForgeSourceObservation = ForgeSource & { pullRequestId?: string };
