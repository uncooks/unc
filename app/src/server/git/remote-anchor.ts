import { z } from "zod";

const id = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const remoteAnchorSchema = z.strictObject({
  accountId: z.string(),
  projectId: z.string().nullable(),
  remoteId: z.string().nullable(),
  repoUrl: z.string(),
  provider: z.enum(["github", "gitlab"]),
  forgeRepoId: id.nullable(),
  defaultBranch: z.string().nullable(),
  purpose: z.enum(["automation", "webhook_admin", "recovery"]),
  kind: z.enum(["github_app", "gitlab_bot", "pat"]),
  integrationId: z.string(),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
  installationId: id.nullable(),
  slot: z.strictObject({ secretId: z.string(), updatedAt: z.string(), kid: z.string() }).nullable(),
  patMembershipExpiresAt: z.iso.datetime().nullable(),
  grant: z
    .strictObject({
      kind: z.enum(["group", "project"]),
      path: z.string(),
      userId: id,
      expiry: z.string().nullable(),
    })
    .nullable(),
  expiresAt: z.string().nullable(),
});
export type RemoteAnchor = z.infer<typeof remoteAnchorSchema>;
