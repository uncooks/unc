import { z } from "zod";

export const slackPermissionWitnessSchema = z.object({
  installationId: z.string(),
  accountId: z.string(),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
  workspaceId: z.string(),
  providerUserId: z.string(),
  channelId: z.string(),
  member: z.boolean(),
  user: z.object({
    id: z.string(),
    team_id: z.string().optional(),
    deleted: z.boolean().optional(),
    is_bot: z.boolean().optional(),
    is_restricted: z.boolean().optional(),
    is_ultra_restricted: z.boolean().optional(),
    is_stranger: z.boolean().optional(),
    profile: z.object({ email: z.string().optional() }).optional(),
    enterprise_user: z
      .object({ id: z.string().optional(), enterprise_id: z.string().optional() })
      .optional(),
  }),
  authTest: z.object({
    user_id: z.string(),
    team_id: z.string().optional(),
    enterprise_id: z.string().optional(),
    is_enterprise_install: z.boolean().optional(),
  }),
});
